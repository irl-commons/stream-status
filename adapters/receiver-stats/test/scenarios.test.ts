import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { Reader, validate } from "@irl-commons/stream-status";
import { CODE, loadScenario, renderScenario } from "../src/index.js";
import { PKG, leaks, loadCore, scenarioFiles } from "./helpers.js";

const core = loadCore();
const files = scenarioFiles();

test("the scenario fixtures are what scripts/make-fixtures.mjs writes", () => {
  execFileSync(process.execPath, [path.join(PKG, "scripts/make-fixtures.mjs"), "--check"], { stdio: "pipe" });
});

for (const file of files) {
  const name = path.relative(path.join(PKG, "fixtures"), file);
  test(`scenario ${name}: every snapshot is valid, private data stays out, and the expected states appear`, () => {
    const scenario = loadScenario(file);
    const rendered = renderScenario(scenario);
    assert.equal(rendered.length, scenario.steps.length);
    const reader = new Reader();
    const lamp = new core.Reader();
    let point: unknown;
    for (const { step, snapshot, point: p } of rendered) {
      assert.deepEqual(validate(snapshot), [], `t=${step.t_ms}`);
      assert.deepEqual(leaks(snapshot), [], `t=${step.t_ms}: private strings in the snapshot`);
      assert.equal(reader.receive(snapshot, step.t_ms), "accepted");
      assert.equal(lamp.receive(JSON.stringify(snapshot), step.t_ms), "accepted");
      point = p;
      const expect = scenario.expect?.find((e) => e.t_ms === step.t_ms);
      if (!expect) continue;
      const where = `${name} t=${step.t_ms}`;
      if (expect.live) assert.equal(snapshot.live.state, expect.live, `${where}: live`);
      if (expect.findings) {
        const got = Object.fromEntries(snapshot.findings.map((f) => [f.code, `${f.status}/${f.severity}`]));
        assert.deepEqual(got, expect.findings, `${where}: findings`);
      }
      const d = core.describe(lamp, step.t_ms + 1, { point });
      if (expect.lamp) assert.equal(d.state, expect.lamp, `${where}: lamp (${d.sentence})`);
      if (expect.says) assert.ok(d.sentence.toLowerCase().includes(expect.says.toLowerCase()), `${where}: "${d.sentence}" should say "${expect.says}"`);
    }
    // Every expectation has a step to check it against.
    for (const e of scenario.expect ?? []) assert.ok(scenario.steps.some((s) => s.t_ms === e.t_ms), `${name}: no step at ${e.t_ms}`);
  });
}

test("coverage: each receiver reaches every state the lamp knows", () => {
  const matrix: Record<string, Set<string>> = {};
  for (const file of files) {
    const scenario = loadScenario(file);
    const seen = (matrix[scenario.receiver] ??= new Set());
    const lamp = new core.Reader();
    for (const { step, snapshot, point } of renderScenario(scenario)) {
      seen.add(`live:${snapshot.live.state}`);
      for (const f of snapshot.findings) seen.add(`${f.code}:${f.status}/${f.severity}`);
      lamp.receive(snapshot, step.t_ms);
      seen.add(`lamp:${core.describe(lamp, step.t_ms + 1, { point }).state}`);
    }
  }
  const everywhere = [
    "live:live", "live:not_live", "live:unknown",
    `${CODE.LOW_BITRATE}:active/warning`, `${CODE.LOW_BITRATE}:active/critical`, `${CODE.LOW_BITRATE}:cleared/critical`,
    `${CODE.FEED_STOPPED}:active/warning`, `${CODE.FEED_STOPPED}:cleared/warning`,
    `${CODE.STATS_STALE}:active/warning`, `${CODE.STATS_STALE}:cleared/warning`,
    "lamp:live", "lamp:warning", "lamp:critical", "lamp:ended", "lamp:offline", "lamp:unknown",
  ];
  const srtOnly = [`${CODE.PACKET_LOSS}:active/warning`, `${CODE.PACKET_LOSS}:cleared/warning`, `${CODE.HIGH_RTT}:active/warning`, `${CODE.HIGH_RTT}:cleared/warning`];
  for (const receiver of ["sls", "mediamtx", "nginx_rtmp"]) {
    const seen = matrix[receiver]!;
    for (const item of everywhere) assert.ok(seen.has(item), `${receiver} never reaches ${item}`);
    if (receiver !== "nginx_rtmp") for (const item of srtOnly) assert.ok(seen.has(item), `${receiver} never reaches ${item}`);
  }
});
