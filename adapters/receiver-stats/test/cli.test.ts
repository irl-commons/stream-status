// The command line, run as a user would: separate processes, real ports.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { validate } from "@irl-commons/stream-status";
import type { Snapshot } from "@irl-commons/stream-status";
import { PKG } from "./helpers.js";

const CLI = path.join(PKG, "dist/src/cli.js");

function run(...args: string[]) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 20_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("cli: help, version, and wrong input exit 2 with a reason", () => {
  const help = run("--help");
  assert.equal(help.code, 0);
  assert.match(help.out, /status-lamp serve --source sls\|mediamtx\|nginx --url URL/);
  assert.match(run("--version").out, /^\d+\.\d+\.\d+\n$/);
  assert.equal(run().code, 2);
  const unknown = run("bogus");
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /unknown command "bogus"/);
  const source = run("serve", "--source", "wowza", "--url", "http://127.0.0.1:1");
  assert.equal(source.code, 2);
  assert.match(source.err, /--source must be sls, mediamtx or nginx/);
  assert.match(run("serve", "--source", "sls").err, /--url is required/);
  assert.match(run("serve", "--source", "sls", "--url", "ftp://x/stats").err, /http/);
  assert.match(run("serve", "--source", "sls", "--url", "http://127.0.0.1:1/stats", "--interval", "abc").err, /--interval/);
  assert.match(run("render").err, /render needs a scenario file/);
  assert.equal(run("render", "no-such-file.json").code, 2);
});

test("cli: new-id prints a valid sender id", () => {
  const id = run("new-id").out.trim();
  assert.match(id, /^[a-z0-9]{12}$/);
  assert.notEqual(id, run("new-id").out.trim());
});

test("cli: render prints one valid snapshot per step, or writes files", () => {
  const scenario = path.join(PKG, "fixtures/nginx/03-bitrate-collapse.json");
  const steps = JSON.parse(readFileSync(scenario, "utf8")).steps.length;
  const lines = run("render", scenario).out.trim().split("\n");
  assert.equal(lines.length, steps);
  for (const line of lines) assert.deepEqual(validate(JSON.parse(line)), []);
  const dir = mkdtempSync(path.join(os.tmpdir(), "status-lamp-render-"));
  try {
    const r = run("render", scenario, "--out", dir);
    assert.equal(r.code, 0);
    assert.equal(readdirSync(dir).length, steps);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function start(args: string[], ready: RegExp): Promise<{ child: ChildProcess; match: RegExpExecArray; log: () => string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    const timer = setTimeout(() => reject(new Error(`no "${ready}" in: ${err}`)), 10_000);
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      err += chunk;
      const match = ready.exec(err);
      if (match) {
        clearTimeout(timer);
        resolve({ child, match, log: () => err });
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`exited ${code}: ${err}`));
    });
  });
}

async function stop(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.removeAllListeners("exit");
  const gone = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await gone;
}

async function json(url: string): Promise<{ status: number; body: any }> {
  const res = await fetch(url);
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
}

test("cli: mock-receiver and serve, as two processes, report live then unknown when the receiver goes away", { timeout: 40_000 }, async () => {
  let mock: ChildProcess | undefined;
  let bridge: ChildProcess | undefined;
  try {
    const m = await start(["mock-receiver", "--scenario", path.join(PKG, "fixtures/sls/01-healthy.json"), "--speed", "10", "--loop"], /on http:\/\/127\.0\.0\.1:(\d+)\/stats/);
    mock = m.child;
    const b = await start(
      ["serve", "--source", "sls", "--url", `http://127.0.0.1:${m.match[1]}/stats`, "--stream", "publish/live/feed1", "--port", "0", "--interval", "250", "--timeout", "300", "--stale-after", "1000"],
      /lamp: http:\/\/127\.0\.0\.1:(\d+)\/lamp\.html/,
    );
    bridge = b.child;
    const base = `http://127.0.0.1:${b.match[1]}`;
    let snapshot: Snapshot | undefined;
    for (let i = 0; i < 60; i++) {
      const r = await json(`${base}/status.json`);
      if (r.status === 200 && r.body.live.state === "live") {
        snapshot = r.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(snapshot, `never live: ${b.log()}`);
    assert.deepEqual(validate(snapshot), []);
    assert.equal(snapshot.source.software, "status-lamp/0.1.0");
    assert.match(b.log(), /sender id [a-z0-9]{12} for this run/);
    assert.match(b.log(), /live=live/);
    const page = await fetch(`${base}/lamp.html`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /^default-src 'none'/);

    await stop(mock);
    mock = undefined;
    let after: Snapshot | undefined;
    for (let i = 0; i < 60; i++) {
      const r = await json(`${base}/status.json`);
      if (r.body.live.state === "unknown") {
        after = r.body;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(after, "went unknown once the receiver was gone");
    assert.deepEqual(validate(after), []);
    assert.ok(after.findings.some((f) => f.code === "x_statuslamp.relay.stats_stale" && f.status === "active"));
    assert.match(b.log(), /live=unknown/);
  } finally {
    await stop(bridge);
    await stop(mock);
  }
});

test("cli: serve --replay and demo serve the pages and a valid status", { timeout: 20_000 }, async () => {
  let child: ChildProcess | undefined;
  try {
    const s = await start(["demo", "--receiver", "mediamtx", "--port", "0", "--speed", "4"], /lamp: http:\/\/127\.0\.0\.1:(\d+)\/lamp\.html/);
    child = s.child;
    const base = `http://127.0.0.1:${s.match[1]}`;
    let r = await json(`${base}/status.json`);
    for (let i = 0; i < 30 && r.status !== 200; i++) {
      await new Promise((res) => setTimeout(res, 100));
      r = await json(`${base}/status.json`);
    }
    assert.equal(r.status, 200);
    assert.deepEqual(validate(r.body), []);
    const config = await json(`${base}/config.json`);
    assert.equal(config.body.mode, "replay");
    assert.equal(config.body.receiver_name, "MediaMTX");
    const index = await fetch(`${base}/`);
    assert.match(await index.text(), /lamp\.html/);
  } finally {
    await stop(child);
  }
});
