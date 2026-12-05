// The pages: their reader agrees with the reference readers on the shared
// fixtures, every lamp state has a shape and a word, and the built files are
// self-contained and match their own Content-Security-Policy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Reader, validate } from "@irl-commons/stream-status";
import { CODE, Synthesizer } from "../src/index.js";
import type { PollResult } from "../src/index.js";
import { PKG, REPO, at, havePython, loadCore } from "./helpers.js";

const core = loadCore();
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

interface Manifest {
  suites: Record<string, { capability: string; files: string[] }>;
}

/** The pages' reader run over fixtures/reader, as a conformance report tools/conformance.py can compare. */
function uiReport() {
  const manifest = JSON.parse(readFileSync(path.join(REPO, "fixtures/manifest.json"), "utf8")) as Manifest;
  const results: Record<string, unknown> = {};
  let failed = 0;
  for (const [suite, entry] of Object.entries(manifest.suites)) {
    for (const file of entry.files) {
      if (suite !== "reader") {
        results[file] = { result: "skip" };
        continue;
      }
      const testCase = JSON.parse(readFileSync(path.join(REPO, "fixtures", file), "utf8"));
      const reader = new core.Reader();
      const outcomes: string[] = [];
      const views: unknown[] = [];
      const why: string[] = [];
      testCase.steps.forEach((step: Record<string, any>, n: number) => {
        if ("receive" in step) {
          const outcome = reader.receive(step.receive, step.rx_ms);
          outcomes.push(outcome);
          if ("outcome" in step && outcome !== step.outcome) why.push(`step ${n}: ${outcome} != ${step.outcome}`);
        } else {
          const view = plain(reader.view(step.at_ms));
          views.push(view);
          for (const [key, expected] of Object.entries(step.expect)) {
            try {
              assert.deepStrictEqual(view[key], expected);
            } catch {
              why.push(`step ${n}: ${key} = ${JSON.stringify(view[key])}, expected ${JSON.stringify(expected)}`);
            }
          }
        }
      });
      if (why.length) failed += 1;
      results[file] = why.length ? { result: "fail", observed: { outcomes, views }, why } : { result: "pass", observed: { outcomes, views } };
    }
  }
  return { report: { format: "stream-status-conformance-report", v: 0, implementation: "status-lamp-ui", capabilities: ["reader"], results }, failed };
}

test("the pages' reader passes the shared reader fixtures", () => {
  const { report, failed } = uiReport();
  const fails = Object.entries(report.results).filter(([, r]) => (r as { result: string }).result === "fail");
  assert.equal(failed, 0, JSON.stringify(fails, null, 2));
});

test("the pages' reader observes exactly what the TypeScript reader does", () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO, "fixtures/manifest.json"), "utf8")) as Manifest;
  for (const file of manifest.suites.reader!.files) {
    const testCase = JSON.parse(readFileSync(path.join(REPO, "fixtures", file), "utf8"));
    const ours = new core.Reader();
    const reference = new Reader();
    for (const step of testCase.steps as Array<Record<string, any>>) {
      if ("receive" in step) assert.equal(ours.receive(step.receive, step.rx_ms), reference.receive(step.receive, step.rx_ms), file);
      else assert.deepEqual(plain(ours.view(step.at_ms)), plain(reference.view(step.at_ms)), `${file} at ${step.at_ms}`);
    }
  }
});

test("tools/conformance.py agrees: the pages' reader and the Python reference observe the same", { skip: !havePython() && "python3 with jsonschema is not installed" }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "status-lamp-conformance-"));
  try {
    const python = execFileSync("python3", [path.join(REPO, "tools/stream_status.py"), "report"], { encoding: "utf8", maxBuffer: 32 << 20 });
    writeFileSync(path.join(dir, "python.json"), python);
    writeFileSync(path.join(dir, "ui.json"), JSON.stringify(uiReport().report));
    const out = execFileSync("python3", [path.join(REPO, "tools/conformance.py"), path.join(dir, "python.json"), path.join(dir, "ui.json")], { encoding: "utf8" });
    assert.match(out, /ok|agree|pass/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every valid fixture in the repo reads as some lamp state with a shape, a word and a sentence", () => {
  const manifest = JSON.parse(readFileSync(path.join(REPO, "fixtures/manifest.json"), "utf8")) as Manifest;
  for (const file of manifest.suites.valid!.files) {
    const { snapshot } = JSON.parse(readFileSync(path.join(REPO, "fixtures", file), "utf8"));
    const reader = new core.Reader();
    assert.equal(reader.receive(snapshot, 0), "accepted", file);
    const d = core.describe(reader, 10);
    assert.ok(core.LAMP[d.state], `${file}: ${d.state}`);
    assert.equal(d.word, core.LAMP[d.state].word);
    assert.ok(core.SHAPES[d.shape], `${file}: shape ${d.shape}`);
    assert.ok(d.sentence.length > 10 && /[.!?]$/.test(d.sentence), `${file}: "${d.sentence}"`);
    for (const f of d.findings) assert.match(f.fixUrl, /^https:\/\//);
    // After valid_for_ms nothing is believed any more.
    assert.equal(core.describe(reader, snapshot.valid_for_ms + 1).state, "unknown", file);
  }
});

// --- lamp states from synthesized snapshots -----------------------------------

function lampAfter(results: Array<PollResult>, intervalMs = 2000) {
  const synth = new Synthesizer({ receiver: "sls", sourceId: "ui-test", boot: "b1", intervalMs });
  const reader = new core.Reader();
  const timeline = new core.Timeline();
  let last;
  results.forEach((r, i) => {
    last = synth.step(r, at(i * intervalMs));
    assert.deepEqual(validate(last.snapshot), []);
    reader.receive(last.snapshot, i * intervalMs);
    timeline.observe(last.snapshot);
  });
  const nowMs = (results.length - 1) * intervalMs + 1;
  return { d: core.describe(reader, nowMs, { point: last!.point }), timeline, reader, nowMs };
}

const live = (bps: number, extra: Record<string, number> = {}): PollResult => ({ ok: true, sample: { publisher: { bitrateBps: bps, connectedMs: 120_000, ...extra } } });
const none: PollResult = { ok: true, sample: { publisher: null } };
const fail: PollResult = { ok: false, failure: "timeout" };

test("lamp: each state has its own shape and word, and the sentence says what to do", () => {
  const cases: Array<[string, PollResult[], string, string, RegExp]> = [
    ["live", [live(5e6), live(5e6)], "Live", "circle", /^Live\. The feed is arriving steadily at 5\.0 Mbps\.$/],
    ["warning", [live(5e6), live(6e5)], "Warning", "triangle", /bitrate/i],
    ["critical", [live(5e6), live(1e5)], "Critical", "octagon", /bitrate/i],
    ["ended", [live(5e6), none], "Ended", "square", /^The feed just stopped reaching the receiver\.$/],
    ["offline", [none, none], "Offline", "bar", /^Offline/],
    ["unknown", [live(5e6), fail, fail, fail, fail, fail], "Unknown", "ring", /Can't tell whether you're live\./],
  ];
  const shapes = new Set<string>();
  for (const [state, results, word, shape, says] of cases) {
    const { d } = lampAfter(results);
    assert.equal(d.state, state, `${state}: ${d.sentence}`);
    assert.equal(d.word, word);
    assert.equal(d.shape, shape);
    assert.match(d.sentence, says, state);
    shapes.add(d.shape);
  }
  assert.equal(shapes.size, cases.length, "no two states share a shape");
});

test("lamp: a stale bridge reads unknown on the reader's own clock, with how long", () => {
  const { reader, nowMs } = lampAfter([live(5e6), live(5e6)]);
  const latest = reader.latest();
  const d = core.describe(reader, nowMs + latest.validForMs + 5000);
  assert.equal(d.state, "unknown");
  assert.equal(d.fresh, false);
  assert.match(d.sentence, /^No news from the status bridge for \d+ s\. Can't tell whether you're live\.$/);
});

test("lamp: the fix link goes to the guide section for the headline finding", () => {
  const { d } = lampAfter([live(5e6), live(6e5)]);
  assert.equal(d.headline.code, CODE.LOW_BITRATE);
  assert.equal(d.fixUrl, "https://howtoirl.org/something-wrong#lower-bitrate");
  const custom = core.describe(lampAfter([live(5e6), live(6e5)]).reader, 2001, { fixGuide: { default: "https://example.org/fix", codes: { [CODE.LOW_BITRATE]: "javascript:alert(1)" } } });
  assert.equal(custom.fixUrl, "https://howtoirl.org/fix", "only http(s) links are ever followed");
});

test("lamp: the announcement key changes only when the state or headline does", () => {
  const a = lampAfter([live(5e6), live(5e6)]).d;
  const b = lampAfter([live(5e6), live(5.2e6), live(4.9e6)]).d;
  const c = lampAfter([live(5e6), live(6e5)]).d;
  assert.equal(a.key, b.key);
  assert.notEqual(a.key, c.key);
});

test("timeline: live, worse, recovered and the stop, newest first", () => {
  const results = [live(5e6), live(6e5), live(1e5), ...Array(7).fill(live(5e6)), none];
  const { timeline } = lampAfter(results);
  const texts = timeline.events.map((e: { text: string }) => e.text);
  assert.equal(texts[texts.length - 1], "Live");
  assert.ok(texts.some((t: string) => /\(worse\)/.test(t)), texts.join(" | "));
  assert.ok(texts.some((t: string) => /bitrate/i.test(t) && timeline.events.find((e: { text: string }) => e.text === t).level === "cleared"), texts.join(" | "));
  assert.match(texts[0]!, /Feed stopped|stopped/i);
  const asText = timeline.asText();
  assert.match(asText, /^\d\d:\d\d:\d\d {2}/);
  timeline.contactChanged(false, Date.now());
  assert.equal(timeline.events[0].level, "unknown");
});

// --- the built files ------------------------------------------------------------

test("ui/*.html are what scripts/build-ui.mjs writes", () => {
  execFileSync(process.execPath, [path.join(PKG, "scripts/build-ui.mjs"), "--check"], { stdio: "pipe" });
});

for (const name of ["lamp", "mod"]) {
  const html = readFileSync(path.join(PKG, `ui/${name}.html`), "utf8");
  test(`${name}.html: self-contained, and its CSP allows exactly its own inline code`, () => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
    assert.ok(csp, "has a CSP meta");
    assert.match(csp!, /^default-src 'none';/);
    assert.doesNotMatch(csp!, /unsafe-inline|unsafe-eval|\*/);
    const sha = (text: string) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
    assert.ok(scripts.length >= 2 && styles.length === 1);
    const scriptSrc = /script-src ([^;]+)/.exec(csp!)![1]!.trim().split(/\s+/);
    const styleSrc = /style-src ([^;]+)/.exec(csp!)![1]!.trim().split(/\s+/);
    assert.deepEqual(scriptSrc.sort(), scripts.map(sha).sort());
    assert.deepEqual(styleSrc, styles.map(sha));
    // Nothing is fetched from anywhere: no src/href to other places, no imports, no fonts.
    assert.doesNotMatch(html, /<script\s[^>]*src=|<link\s|<iframe|<img\s|@import|@font-face|url\(\s*['"]?(https?:)?\/\//i);
    // Inline handlers and style attributes would be blocked by the CSP: there must be none.
    assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i);
    assert.doesNotMatch(html, /\sstyle\s*=\s*["']/i);
    // Every literal URL is the fix guide or the default local bridge.
    for (const [url] of html.matchAll(/https?:\/\/[^\s"'<>)\\]+/g)) {
      assert.ok(/^https:\/\/howtoirl\.org\//.test(url) || /^http:\/\/127\.0\.0\.1:8787$/.test(url) || url === "http://www.w3.org/2000/svg", `unexpected URL ${url}`);
    }
  });

  test(`${name}.html: language, viewport, buttons that don't submit, a live region`, () => {
    assert.match(html, /<html lang="en">/);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    assert.match(html, /<title>[^<]+<\/title>/);
    for (const [button] of html.matchAll(/<button\b[^>]*>/g)) assert.match(button, /type="button"/, button);
    assert.match(html, /aria-live="polite"/);
    assert.match(html, /prefers-color-scheme: light/);
    assert.match(html, /data-theme="light"|\[data-theme=light\]|\[data-theme="light"\]/);
    assert.match(html, /prefers-reduced-motion/);
    assert.match(html, /:focus-visible/);
  });
}

test("mod.html opens fix guides safely and has a skip link", () => {
  const html = readFileSync(path.join(PKG, "ui/mod.html"), "utf8");
  const blank = html.match(/target="_blank"/g)?.length ?? 0;
  assert.ok(blank >= 2);
  assert.equal(html.match(/target="_blank" rel="noopener noreferrer"/g)?.length, blank, "every new tab is opened without opener or referrer");
  const skip = /<a class="skip" href="#([a-z-]+)">/.exec(html);
  assert.ok(skip, "skip link");
  assert.match(html, new RegExp(`id="${skip![1]}"`), "skip link target exists");
});
