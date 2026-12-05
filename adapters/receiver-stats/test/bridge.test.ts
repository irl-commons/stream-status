// The bridge over real loopback HTTP: a mock receiver serving scenario
// fixtures, the poller with real timeouts and errors, the synthesizer, and
// the SSE stream a page reads.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { validate } from "@irl-commons/stream-status";
import type { Snapshot } from "@irl-commons/stream-status";
import {
  Bridge, CODE, DEFAULT_THRESHOLDS, LiveDriver, MockReceiver, ReplayDriver, Synthesizer,
  loadScenario, makeAdapter, makeFixGuide, poll,
} from "../src/index.js";
import type { BridgeConfig, ReceiverKind, StepResult } from "../src/index.js";
import { loadPage } from "../src/pages.js";
import { PKG, at, leaks } from "./helpers.js";

const pages = { lamp: loadPage("lamp", PKG), mod: loadPage("mod", PKG) };

function config(receiver: ReceiverKind): BridgeConfig {
  return { receiver, receiver_name: receiver, mode: "live", interval_ms: 150, thresholds: DEFAULT_THRESHOLDS, fix_guide: makeFixGuide() };
}

interface Sse {
  events: Array<{ event: string; data: string }>;
  close(): void;
}

function sse(url: string): Promise<Sse> {
  return new Promise((resolve, reject) => {
    const events: Sse["events"] = [];
    const req = http.get(url, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`status ${res.statusCode}`));
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let event = "message";
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data.push(line.slice(6));
          }
          if (data.length) events.push({ event, data: data.join("\n") });
        }
      });
      resolve({ events, close: () => req.destroy() });
    });
    req.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
    });
  });
}

function request(port: number, pathName: string, options: { method?: string; host?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: pathName, method: options.method ?? "GET", headers: options.host ? { host: options.host } : {} }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** Start a bridge that polls `base` fast, with the given adapter. */
async function liveBridge(receiver: ReceiverKind, base: string, stream: string | undefined) {
  const bridge = new Bridge({ port: 0, config: config(receiver), pages });
  const port = await bridge.listen();
  const synth = new Synthesizer({ receiver, sourceId: "loopback-test", boot: `b${Date.now()}`, intervalMs: 150, staleAfterMs: 600, holdMs: 600 });
  const published: Snapshot[] = [];
  const driver = new LiveDriver(makeAdapter(receiver, stream), synth, { base: new URL(base), timeoutMs: 300 }, 150, (r: StepResult) => {
    published.push(bridge.publish(r.snapshot, r.point));
  });
  return { bridge, port, driver, published };
}

const capture = process.env.STATUS_LAMP_CAPTURE_DIR;

for (const [dir, receiver] of [["sls", "sls"], ["mediamtx", "mediamtx"], ["nginx", "nginx_rtmp"]] as const) {
  test(`loopback ${dir}: polling, HTTP errors, timeouts, stale -> unknown, recovery`, { timeout: 60_000 }, async () => {
    const scenario = loadScenario(path.join(PKG, "fixtures", dir, "05-stale-stats.json"));
    const mock = new MockReceiver(scenario, { advance: "request", hangMs: 5000 });
    const mockPort = await mock.listen();
    const { bridge, port, driver, published } = await liveBridge(receiver, `http://127.0.0.1:${mockPort}`, scenario.stream);
    const stream = await sse(`http://127.0.0.1:${port}/events`);
    driver.start();
    try {
      await until(() => mock.finished, 40_000, "the scenario to play out");
      await sleep(400);
    } finally {
      driver.stop();
      stream.close();
      await bridge.close();
      await mock.close();
    }
    const snapshots = stream.events.filter((e) => e.event === "snapshot").map((e) => JSON.parse(e.data) as Snapshot);
    assert.ok(snapshots.length >= scenario.steps.length - 2, `${snapshots.length} snapshots over SSE`);
    for (const s of snapshots) {
      assert.deepEqual(validate(s), []);
      assert.deepEqual(leaks(s), []);
    }
    const states = snapshots.map((s) => s.live.state).filter((s, i, all) => i === 0 || s !== all[i - 1]);
    assert.deepEqual(states.slice(0, 3), ["live", "unknown", "live"], `live states over time: ${states.join(" > ")}`);
    const failures = new Set(
      snapshots.flatMap((s) => s.findings.filter((f) => f.code === CODE.STATS_STALE && f.status === "active").map((f) => String(f.evidence?.[0]?.value))),
    );
    const expected = { sls: ["http_error", "timeout", "frozen"], mediamtx: ["refused", "http_error", "bad_payload"], nginx: ["bad_payload", "timeout", "frozen"] }[dir];
    assert.ok(expected.some((f) => failures.has(f)), `stale reasons seen: ${[...failures].join(", ")}`);
    if (dir !== "mediamtx") assert.ok(failures.has("frozen") || states.filter((s) => s === "unknown").length >= 2, "frozen stats went unknown too");
    // Not one snapshot claims live while the stats were stale.
    for (const s of snapshots) if (s.findings.some((f) => f.code === CODE.STATS_STALE && f.status === "active")) assert.equal(s.live.state, "unknown");
    assert.equal(published.length >= snapshots.length - 1, true);
    if (capture) {
      const out = path.join(capture, dir);
      mkdirSync(out, { recursive: true });
      snapshots.forEach((s, i) => writeFileSync(path.join(out, `${String(i).padStart(4, "0")}.json`), JSON.stringify(s, null, 2) + "\n"));
    }
  });
}

test("loopback: a receiver that isn't there reads unknown (connection refused)", { timeout: 20_000 }, async () => {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  const deadPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const { bridge, driver, published } = await liveBridge("sls", `http://127.0.0.1:${deadPort}`, undefined);
  driver.start();
  try {
    await until(() => published.length >= 2, 5000, "two snapshots");
  } finally {
    driver.stop();
    await bridge.close();
  }
  const s = published[published.length - 1]!;
  assert.equal(s.live.state, "unknown");
  assert.equal(s.live.since, null);
  assert.equal(s.findings[0]!.code, CODE.STATS_STALE);
  assert.equal(s.findings[0]!.evidence![0]!.value, "refused");
});

test("bridge: HTTP surface is read-only, loopback-only and self-describing", async () => {
  const bridge = new Bridge({ port: 0, config: config("sls"), pages });
  const port = await bridge.listen();
  try {
    assert.equal((await request(port, "/status.json")).status, 503, "no snapshot yet");
    const synth = new Synthesizer({ receiver: "sls", sourceId: "surface-test", boot: "b1" });
    bridge.publish(synth.step({ ok: true, sample: { publisher: { bitrateBps: 5e6, connectedMs: 1000 } } }, at(0)).snapshot);
    const status = await request(port, "/status.json");
    assert.equal(status.status, 200);
    assert.equal(status.headers["cache-control"], "no-store");
    assert.deepEqual(validate(JSON.parse(status.body)), []);
    assert.equal(status.headers["access-control-allow-origin"], undefined, "no CORS unless asked for");
    assert.equal((await request(port, "/status.json", { method: "POST" })).status, 405);
    assert.equal((await request(port, "/status.json", { method: "DELETE" })).status, 405);
    assert.equal((await request(port, "/nope")).status, 404);
    assert.equal((await request(port, "/../package.json")).status, 404);
    assert.equal((await request(port, "/status.json", { host: "attacker.example" })).status, 421, "DNS rebinding guard");
    assert.equal((await request(port, "/status.json", { host: `localhost:${port}` })).status, 200);
    const head = await request(port, "/status.json", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    for (const name of ["lamp", "mod"] as const) {
      const page = await request(port, `/${name}.html`);
      assert.equal(page.status, 200);
      assert.equal(page.headers["content-security-policy"], pages[name].csp, "header matches the page's own policy");
      assert.ok(pages[name].csp.startsWith("default-src 'none'"));
    }
    const cfg = JSON.parse((await request(port, "/config.json")).body);
    assert.equal(cfg.fix_guide.codes[CODE.LOW_BITRATE], "https://howtoirl.org/something-wrong#lower-bitrate");
    assert.equal(JSON.parse((await request(port, "/healthz")).body).published, 1);
    assert.equal(JSON.parse((await request(port, "/backlog.json")).body).length, 1);
  } finally {
    await bridge.close();
  }
});

test("bridge: CORS only for the configured origin", async () => {
  const bridge = new Bridge({ port: 0, config: config("sls"), pages, allowOrigin: "http://studio.local" });
  const port = await bridge.listen();
  try {
    const res = await request(port, "/config.json");
    assert.equal(res.headers["access-control-allow-origin"], "http://studio.local");
    assert.equal((await request(port, "/lamp.html")).headers["access-control-allow-origin"], undefined);
  } finally {
    await bridge.close();
  }
});

test("bridge: an invalid snapshot is never published; readers get unknown instead", async () => {
  const lines: string[] = [];
  const bridge = new Bridge({ port: 0, config: config("sls"), pages, log: (l) => lines.push(l) });
  const port = await bridge.listen();
  try {
    const synth = new Synthesizer({ receiver: "sls", sourceId: "invalid-test", boot: "b1" });
    const good = synth.step({ ok: true, sample: { publisher: { bitrateBps: 5e6, connectedMs: 1000 } } }, at(0)).snapshot;
    const broken = structuredClone(good);
    broken.live.state = "not_live";
    broken.findings.push({ code: "capture.signal_lost", subject: { kind: "capture", id: "x" }, status: "active", severity: "critical", since: good.generated, still_live: true });
    const out = bridge.publish(broken);
    assert.deepEqual(validate(out), []);
    assert.equal(out.live.state, "unknown");
    assert.deepEqual(out.findings, []);
    assert.equal(bridge.counters.suppressed, 1);
    assert.match(lines.join("\n"), /refused to publish an invalid snapshot/);
    assert.equal(JSON.parse((await request(port, "/status.json")).body).live.state, "unknown");
  } finally {
    await bridge.close();
  }
});

test("bridge: a page that connects late gets the backlog and the sparkline history", async () => {
  const bridge = new Bridge({ port: 0, config: config("sls"), pages });
  const port = await bridge.listen();
  const synth = new Synthesizer({ receiver: "sls", sourceId: "backlog-test", boot: "b1" });
  try {
    const results = [5e6, 5e6, 6e5, 6e5, 5e6].map((bps) => ({ ok: true as const, sample: { publisher: { bitrateBps: bps, connectedMs: 60_000 } } }));
    results.forEach((r, i) => {
      const step = synth.step(r, at(i * 2000));
      bridge.publish(step.snapshot, step.point);
    });
    const stream = await sse(`http://127.0.0.1:${port}/events`);
    await until(() => stream.events.some((e) => e.event === "snapshot"), 2000, "the first snapshot");
    stream.close();
    const names = stream.events.map((e) => e.event);
    assert.deepEqual(names.slice(0, 4), ["config", "backlog", "samples", "snapshot"]);
    const backlog = JSON.parse(stream.events[1]!.data) as Snapshot[];
    assert.equal(backlog.length, 2, "only snapshots whose content changed");
    assert.equal(JSON.parse(stream.events[2]!.data).length, 5);
  } finally {
    await bridge.close();
  }
});

test("replay driver plays every step and stops", async () => {
  const scenario = loadScenario(path.join(PKG, "fixtures/sls/03-bitrate-collapse.json"));
  const synth = new Synthesizer({ receiver: "sls", sourceId: "replay-test", boot: "b1" });
  const seen: Snapshot[] = [];
  await new Promise<void>((resolve) => {
    new ReplayDriver(scenario, synth, (r) => seen.push(r.snapshot), { speed: 200, onEnd: resolve }).start();
  });
  assert.equal(seen.length, scenario.steps.length);
  assert.ok(seen.some((s) => s.findings.some((f) => f.severity === "critical")));
});

test("poll: sends configured headers, caps the body, times out", { timeout: 10_000 }, async () => {
  let auth: string | undefined;
  const server = http.createServer((req, res) => {
    auth = req.headers.authorization;
    if (req.url === "/big") res.end("x".repeat(64 * 1024));
    else if (req.url === "/slow") setTimeout(() => res.end("{}"), 2000);
    else res.end('{"publishers":{},"status":"ok"}');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  try {
    const ok = await poll(makeAdapter("sls", undefined, "/stats"), { base, timeoutMs: 1000, headers: { authorization: "secret-key" } }, at(0));
    assert.ok(ok.ok);
    assert.equal(auth, "secret-key");
    const big = await poll(makeAdapter("sls", undefined, "/big"), { base, timeoutMs: 1000, maxBytes: 1024 }, at(0));
    assert.deepEqual(big, { ok: false, failure: "bad_payload" });
    const slow = await poll(makeAdapter("sls", undefined, "/slow"), { base, timeoutMs: 200 }, at(0));
    assert.deepEqual(slow, { ok: false, failure: "timeout" });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
