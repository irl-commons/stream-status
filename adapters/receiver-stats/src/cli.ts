#!/usr/bin/env node
// status-lamp: receiver stats in, stream-status out.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { RECEIVER_NAMES } from "./codes.js";
import type { ReceiverKind } from "./codes.js";
import { LiveDriver, ReplayDriver } from "./drivers.js";
import type { Driver } from "./drivers.js";
import { loadFixGuide } from "./fix-guide.js";
import { MockReceiver } from "./mock-receiver.js";
import { loadPage, packageRoot } from "./pages.js";
import { renderScenario } from "./replay.js";
import { loadScenario, makeAdapter } from "./scenario.js";
import type { Scenario } from "./scenario.js";
import { Bridge } from "./server.js";
import { DEFAULT_THRESHOLDS, Synthesizer } from "./synth.js";
import type { StepResult, Thresholds } from "./synth.js";

const VERSION = "0.1.0";

const USAGE = `status-lamp ${VERSION}: receiver stats in, stream-status out

  status-lamp serve --source sls|mediamtx|nginx --url URL [options]
      Poll a receiver's stats and serve stream-status snapshots, the lamp and the mod view.
        sls       --url http://127.0.0.1:8181/stats
        mediamtx  --url http://127.0.0.1:9997      (the control API)
        nginx     --url http://127.0.0.1:8080/stat
  status-lamp serve --replay SCENARIO.json [--speed N] [--loop] [options]
      The same, played from a scenario fixture instead of a receiver.
  status-lamp demo [--receiver sls|mediamtx|nginx] [--speed N] [--port N]
      Replay the showcase scenario in a loop. Then open http://127.0.0.1:8787/
  status-lamp render SCENARIO.json [--out DIR]
      Print every snapshot a scenario produces (NDJSON), or write them as files.
  status-lamp mock-receiver --scenario SCENARIO.json [--port N] [--advance time|request] [--speed N] [--loop]
      Serve a scenario as a fake receiver stats endpoint on 127.0.0.1.
  status-lamp new-id
      Print a random sender id for --source-id.

Options for serve:
  --stream NAME        stream to follow (SLS publisher key, MediaMTX path, nginx app/stream);
                       optional when the receiver has exactly one
  --port N             bridge port (8787)          --host ADDR     bind address (127.0.0.1)
  --interval MS        poll and publish interval (2000)
  --timeout MS         per-request timeout (1500)  --stale-after MS  unknown after (6000)
  --hold MS            healthy time before a finding clears (10000)
  --low-kbps N         low bitrate below (800)     --collapse-kbps N  collapsed below (200)
  --rtt-warn-ms N      high RTT from (1000)        --loss-warn R      loss share from (0.05)
  --drop-warn N        late packets per 10 s from (5)
  --source-id ID       stable sender id (default: random per run; see new-id)
  --api-key-env VAR    send the value of $VAR as the Authorization header (SLS api_keys)
  --fix-guide FILE     JSON {"default": url, "codes": {code: url}} merged over the defaults
  --fix-base URL       replace https://howtoirl.org in the default fix-guide links
  --allow-origin O     let pages from origin O read the JSON and events (CORS)
  --quiet              no log lines
`;

type Args = { _: string[]; [key: string]: string | boolean | string[] };

function parseArgs(argv: string[]): Args {
  const args: Args = { _: [] };
  const flags = new Set(["loop", "quiet", "help", "version"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "-h") args.help = true;
    else if (arg.startsWith("--")) {
      const [name, inline] = arg.slice(2).split("=", 2) as [string, string | undefined];
      if (flags.has(name)) args[name] = true;
      else if (inline !== undefined) args[name] = inline;
      else {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
        args[name] = value;
        i += 1;
      }
    } else args._.push(arg);
  }
  return args;
}

function str(args: Args, name: string): string | undefined {
  const value = args[name];
  return typeof value === "string" ? value : undefined;
}

function numArg(args: Args, name: string, fallback: number, min = 0): number {
  const value = str(args, name);
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) throw new Error(`--${name} must be a number >= ${min}`);
  return n;
}

function receiverKind(value: string | undefined): ReceiverKind {
  switch (value) {
    case "sls":
    case "srt-live-server":
      return "sls";
    case "mediamtx":
      return "mediamtx";
    case "nginx":
    case "nginx-rtmp":
    case "nginx_rtmp":
      return "nginx_rtmp";
    default:
      throw new Error("--source must be sls, mediamtx or nginx");
  }
}

function resolveTarget(kind: ReceiverKind, raw: string): { base: URL; path?: string } {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--url must be http(s)");
  const base = new URL(url.origin);
  if (kind === "mediamtx") return { base };
  const fallback = kind === "sls" ? "/stats" : "/stat";
  const pathPart = url.pathname === "/" ? fallback : url.pathname;
  return { base, path: pathPart + url.search };
}

function thresholds(args: Args): Thresholds {
  return {
    lowBitrateBps: numArg(args, "low-kbps", DEFAULT_THRESHOLDS.lowBitrateBps / 1000) * 1000,
    collapseBitrateBps: numArg(args, "collapse-kbps", DEFAULT_THRESHOLDS.collapseBitrateBps / 1000) * 1000,
    rttWarnMs: numArg(args, "rtt-warn-ms", DEFAULT_THRESHOLDS.rttWarnMs, 1),
    lossWarnRatio: numArg(args, "loss-warn", DEFAULT_THRESHOLDS.lossWarnRatio),
    dropWarnPackets: numArg(args, "drop-warn", DEFAULT_THRESHOLDS.dropWarnPackets),
    dropCriticalRatio: DEFAULT_THRESHOLDS.dropCriticalRatio,
  };
}

function newId(): string {
  return randomBytes(6).toString("hex");
}

function logger(quiet: boolean): (line: string) => void {
  return quiet ? () => {} : (line) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${line}\n`);
}

/** A log line whenever the stream's state or its open findings change. */
function changeLogger(log: (line: string) => void): (result: StepResult) => void {
  let last = "";
  return ({ snapshot }) => {
    const open = snapshot.findings.filter((f) => f.status !== "cleared").map((f) => `${f.code.split(".").pop()}:${f.status}/${f.severity}`);
    const line = `live=${snapshot.live.state}${open.length ? ` ${open.join(" ")}` : ""}`;
    if (line !== last) log(line);
    last = line;
  };
}

async function serve(args: Args, replay?: { scenario: Scenario; speed: number; loop: boolean }): Promise<void> {
  const log = logger(args.quiet === true);
  const interval = numArg(args, "interval", replay?.scenario.interval_ms ?? 2000, 100);
  let receiver: ReceiverKind;
  let target: { base: URL; path?: string } | undefined;
  if (replay) receiver = replay.scenario.receiver;
  else {
    receiver = receiverKind(str(args, "source"));
    const url = str(args, "url");
    if (!url) throw new Error("--url is required (or use --replay)");
    target = resolveTarget(receiver, url);
  }
  let sourceId = str(args, "source-id");
  if (!sourceId) {
    sourceId = replay ? "statuslamp-demo" : newId();
    if (!replay) log(`sender id ${sourceId} for this run; pass --source-id ${sourceId} to keep it across restarts`);
  }
  const t = thresholds(args);
  const synth = new Synthesizer({
    ...(replay?.scenario.options ?? {}),
    receiver,
    sourceId,
    boot: newId(),
    software: `status-lamp/${VERSION}`,
    intervalMs: interval,
    staleAfterMs: numArg(args, "stale-after", replay?.scenario.options?.staleAfterMs ?? Math.max(6000, 3 * interval), 1),
    holdMs: numArg(args, "hold", replay?.scenario.options?.holdMs ?? 10_000),
    thresholds: t,
  });
  const allowOrigin = str(args, "allow-origin");
  const root = packageRoot();
  const bridge = new Bridge({
    host: str(args, "host") ?? "127.0.0.1",
    port: numArg(args, "port", 8787),
    config: {
      receiver,
      receiver_name: RECEIVER_NAMES[receiver],
      mode: replay ? "replay" : "live",
      interval_ms: interval,
      thresholds: t,
      fix_guide: loadFixGuide(str(args, "fix-guide"), str(args, "fix-base")),
    },
    pages: { lamp: loadPage("lamp", root), mod: loadPage("mod", root) },
    ...(allowOrigin ? { allowOrigin } : {}),
    log,
  });
  const port = await bridge.listen();
  const onChange = changeLogger(log);
  const publish = (result: StepResult) => {
    const published = bridge.publish(result.snapshot, result.point);
    onChange({ ...result, snapshot: published });
  };
  let driver: Driver;
  if (replay) {
    driver = new ReplayDriver(replay.scenario, synth, publish, { speed: replay.speed, loop: replay.loop, onEnd: () => log("replay finished; still serving the last snapshot (it will go stale)") });
  } else {
    const headers: Record<string, string> = {};
    const keyEnv = str(args, "api-key-env");
    if (keyEnv) {
      const key = process.env[keyEnv];
      if (!key) throw new Error(`$${keyEnv} is empty`);
      headers.authorization = key;
    }
    const adapter = makeAdapter(receiver, str(args, "stream"), target!.path);
    driver = new LiveDriver(adapter, synth, { base: target!.base, timeoutMs: numArg(args, "timeout", 1500, 1), headers }, interval, publish);
    log(`reading ${RECEIVER_NAMES[receiver]} at ${target!.base.origin}${target!.path ?? ""}`);
  }
  driver.start();
  const host = str(args, "host") ?? "127.0.0.1";
  const shown = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  log(`lamp: http://${shown}:${port}/lamp.html   mod view: http://${shown}:${port}/mod.html   snapshot: http://${shown}:${port}/status.json`);
  const shutdown = () => {
    driver.stop();
    void bridge.close().then(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const command = args._[0];
  if (args.version) {
    console.log(VERSION);
    return 0;
  }
  if (args.help || command === undefined || command === "help") {
    console.log(USAGE);
    return command === undefined && !args.help ? 2 : 0;
  }
  switch (command) {
    case "serve": {
      const replay = str(args, "replay");
      if (replay) {
        await serve(args, { scenario: loadScenario(replay), speed: numArg(args, "speed", 1, 0.1), loop: args.loop === true });
      } else {
        await serve(args);
      }
      return -1; // keeps running
    }
    case "demo": {
      const which = receiverKind(str(args, "receiver") ?? "sls");
      const dir = which === "nginx_rtmp" ? "nginx" : which;
      const file = path.join(packageRoot(), "fixtures", dir, "00-showcase.json");
      await serve(args, { scenario: loadScenario(file), speed: numArg(args, "speed", 1, 0.1), loop: true });
      return -1;
    }
    case "render": {
      const file = args._[1];
      if (!file) throw new Error("render needs a scenario file");
      const rendered = renderScenario(loadScenario(file));
      const out = str(args, "out");
      if (out) {
        mkdirSync(out, { recursive: true });
        rendered.forEach((item, i) => writeFileSync(path.join(out, `${String(i).padStart(4, "0")}.json`), JSON.stringify(item.snapshot, null, 2) + "\n"));
        console.error(`wrote ${rendered.length} snapshots to ${out}`);
      } else {
        for (const item of rendered) process.stdout.write(JSON.stringify(item.snapshot) + "\n");
      }
      return 0;
    }
    case "mock-receiver": {
      const file = str(args, "scenario");
      if (!file) throw new Error("mock-receiver needs --scenario FILE");
      const scenario = loadScenario(file);
      const advance = str(args, "advance") === "request" ? "request" : "time";
      const mock = new MockReceiver(scenario, { port: numArg(args, "port", 0), advance, speed: numArg(args, "speed", 1, 0.1), loop: args.loop === true });
      const port = await mock.listen();
      const paths = { sls: "/stats", mediamtx: "", nginx_rtmp: "/stat" };
      const source = { sls: "sls", mediamtx: "mediamtx", nginx_rtmp: "nginx" }[scenario.receiver];
      console.error(`mock ${RECEIVER_NAMES[scenario.receiver]} on http://127.0.0.1:${port}${paths[scenario.receiver]} (${advance} mode)`);
      console.error(`try: status-lamp serve --source ${source} --url http://127.0.0.1:${port}${paths[scenario.receiver]}${scenario.stream ? ` --stream ${scenario.stream}` : ""}`);
      process.once("SIGINT", () => void mock.close().then(() => process.exit(0)));
      return -1;
    }
    case "new-id":
      console.log(newId());
      return 0;
    default:
      console.error(`status-lamp: unknown command "${command}"\n`);
      console.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`status-lamp: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
