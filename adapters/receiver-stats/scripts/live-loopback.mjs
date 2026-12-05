// Plays every scenario fixture through the real network path and saves what a
// page would receive:
//
//   mock receiver (HTTP, 127.0.0.1)  ->  poller + adapter  ->  synthesizer
//   ->  bridge  ->  /events (SSE)  ->  saved snapshot files
//
// The mock answers each poll with the scenario's next step (the recorded
// receiver body, an HTTP error, a hang until the poll times out, or a closed
// connection). Times are scaled down (150 ms polls) so the whole set runs in
// about a minute; the synthesizer runs on real clocks, exactly as in `serve`.
//
//   node scripts/live-loopback.mjs [--out DIR] [--only sls|mediamtx|nginx]
//   node scripts/cross-validate.mjs --include DIR
//
// Writes DIR/<receiver>-<scenario>/NNNN.json and DIR/summary.json.
// Needs `npm run build` first.
import http from "node:http";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "@irl-commons/stream-status";
import {
  Bridge, DEFAULT_THRESHOLDS, LiveDriver, MockReceiver, RECEIVER_NAMES, Synthesizer, loadScenario, makeAdapter, makeFixGuide,
} from "../dist/src/index.js";
import { loadPage } from "../dist/src/pages.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const out = path.resolve(option("--out", path.join(process.env.TMPDIR ?? tmpdir(), "status-lamp-live-loopback")));
const only = option("--only");
const INTERVAL = 150;
const pages = { lamp: loadPage("lamp", pkg), mod: loadPage("mod", pkg) };

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

function sse(url, onEvent) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`events: HTTP ${res.statusCode}`));
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = "message";
          const data = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data.push(line.slice(6));
          }
          if (data.length) onEvent(event, data.join("\n"));
        }
      });
      resolve(() => req.destroy());
    });
    req.on("error", (error) => {
      if (error.code !== "ECONNRESET") reject(error);
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function play(dir, file) {
  const scenario = loadScenario(path.join(pkg, "fixtures", dir, file));
  const name = `${dir}-${file.replace(/\.json$/, "")}`;
  const mock = new MockReceiver(scenario, { advance: "request", hangMs: 4 * INTERVAL });
  const mockPort = await mock.listen();
  const bridge = new Bridge({
    port: 0,
    config: { receiver: scenario.receiver, receiver_name: RECEIVER_NAMES[scenario.receiver], mode: "live", interval_ms: INTERVAL, thresholds: DEFAULT_THRESHOLDS, fix_guide: makeFixGuide() },
    pages,
  });
  const port = await bridge.listen();
  const synth = new Synthesizer({
    receiver: scenario.receiver,
    sourceId: "statuslamp-loopback",
    boot: name.replace(/[^a-z0-9]/g, "").slice(-16),
    intervalMs: INTERVAL,
    staleAfterMs: 4 * INTERVAL,
    holdMs: 5 * INTERVAL,
    startGraceMs: 2 * INTERVAL,
    keepClearedMs: 20 * INTERVAL,
    endedWindowMs: 40 * INTERVAL,
  });
  const snapshots = [];
  const closeEvents = await sse(`http://127.0.0.1:${port}/events`, (event, data) => {
    if (event === "snapshot") snapshots.push(JSON.parse(data));
  });
  const driver = new LiveDriver(makeAdapter(scenario.receiver, scenario.stream), synth, { base: new URL(`http://127.0.0.1:${mockPort}`), timeoutMs: 2 * INTERVAL }, INTERVAL, (r) => {
    bridge.publish(r.snapshot, r.point);
  });
  const started = Date.now();
  driver.start();
  while (!mock.finished && Date.now() - started < 120_000) await sleep(INTERVAL / 3);
  await sleep(3 * INTERVAL);
  driver.stop();
  closeEvents();
  await bridge.close();
  await mock.close();

  const target = path.join(out, name);
  mkdirSync(target, { recursive: true });
  snapshots.forEach((s, i) => writeFileSync(path.join(target, `${String(i).padStart(4, "0")}.json`), JSON.stringify(s, null, 2) + "\n"));
  const invalid = snapshots.filter((s) => validate(s).length).length;
  const states = [...new Set(snapshots.map((s) => s.live.state))];
  const codes = [...new Set(snapshots.flatMap((s) => s.findings.map((f) => `${f.code.split(".").pop()}:${f.status}/${f.severity}`)))].sort();
  const failures = [...new Set(snapshots.flatMap((s) => s.findings.flatMap((f) => (f.evidence ?? []).filter((e) => e.key === "x_statuslamp.relay.failure").map((e) => e.value))))].sort();
  return { name, steps: scenario.steps.length, snapshots: snapshots.length, invalid, states, codes, failures, ms: Date.now() - started };
}

async function receiverRun(dir) {
  const results = [];
  for (const file of readdirSync(path.join(pkg, "fixtures", dir)).filter((f) => f.endsWith(".json")).sort()) {
    const r = await play(dir, file);
    console.log(`${r.name.padEnd(30)} ${String(r.snapshots).padStart(4)} snapshots over SSE  invalid ${r.invalid}  live: ${r.states.join("/")}${r.failures.length ? `  stale: ${r.failures.join(",")}` : ""}`);
    results.push(r);
  }
  return results;
}

const dirs = ["sls", "mediamtx", "nginx"].filter((d) => !only || d === only);
// One receiver per lane, three lanes at most.
const results = (await Promise.all(dirs.map(receiverRun))).flat();
const total = results.reduce((n, r) => n + r.snapshots, 0);
const invalid = results.reduce((n, r) => n + r.invalid, 0);
writeFileSync(path.join(out, "summary.json"), JSON.stringify({ interval_ms: INTERVAL, total, invalid, results }, null, 2) + "\n");
console.log(`\n${total} snapshots captured over loopback HTTP/SSE from ${results.length} scenarios; ${invalid} invalid (TypeScript validator)`);
console.log(`saved in ${out}; next: node scripts/cross-validate.mjs --include ${out}`);
process.exitCode = invalid ? 1 : 0;
