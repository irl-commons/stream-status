// lamp.html and mod.html in a real headless browser, served by the bridge:
//
//   - each lamp state shows its own shape and its word, never colour alone,
//     at 240, 320 and 400 px wide, in the dark and the light theme;
//   - text keeps 4.5:1 contrast against what it sits on, shapes 3:1;
//   - nothing scrolls sideways, the word and the badge never overlap;
//   - no request leaves the bridge's origin, no console error, no CSP report;
//   - a stale bridge turns the lamp unknown with a dashed "no news" badge;
//   - mod.html: Tab order, a visible focus ring on every stop, the skip link,
//     the theme button, the copy buttons and the fix-guide links.
//
//   node scripts/browser-check.mjs [--out DIR]
//
// Needs `npm run build`, playwright-core and a Chromium it can start. Point
// STATUS_LAMP_PLAYWRIGHT at a folder where playwright-core is installed if it
// isn't installed here (see README). Screenshots and results.json go to --out.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Bridge, CODE, DEFAULT_THRESHOLDS, Synthesizer, makeFixGuide,
} from "../dist/src/index.js";
import { loadPage } from "../dist/src/pages.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const out = path.resolve(option("--out", path.join(process.env.TMPDIR ?? tmpdir(), "status-lamp-browser")));

let chromium;
try {
  const from = process.env.STATUS_LAMP_PLAYWRIGHT ? path.join(path.resolve(process.env.STATUS_LAMP_PLAYWRIGHT), "x.js") : path.join(pkg, "x.js");
  ({ chromium } = createRequire(from)("playwright-core"));
} catch {
  console.error("browser-check: playwright-core is not installed. Install it somewhere and set STATUS_LAMP_PLAYWRIGHT=<that folder>; see README.");
  process.exit(2);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const pages = { lamp: loadPage("lamp", pkg), mod: loadPage("mod", pkg) };
const problems = [];
const passed = [];
const fail = (what) => problems.push(what);
const ok = (what) => passed.push(what);
const check = (cond, what) => (cond ? ok(what) : fail(what));

// --- the stream histories behind each lamp state --------------------------------

const t0 = Date.parse("2026-11-14T21:00:00Z");
const live = (bps, rtt = 60) => ({ ok: true, sample: { publisher: { bitrateBps: bps, rttMs: rtt, latencyMs: 2000, connectedMs: 300_000 } } });
const none = { ok: true, sample: { publisher: null } };
const down = { ok: false, failure: "timeout" };
const wobble = (n, bps) => Array.from({ length: n }, (_, i) => live(bps * (1 + 0.06 * Math.sin(i / 2)), 55 + 20 * Math.sin(i / 3)));

const STATES = {
  live: [...wobble(30, 5.2e6)],
  warning: [...wobble(22, 5.2e6), live(1.4e6, 140), live(7e5, 180), live(6.2e5, 210)],
  critical: [...wobble(22, 5.2e6), live(9e5, 300), live(1.2e5, 900), live(6e4, 1400)],
  ended: [...wobble(25, 5.2e6), none, none],
  offline: [none, none, none],
  unknown: [...wobble(20, 5.2e6), down, down, down, down, down],
};
const WORD = { live: "Live", warning: "Warning", critical: "Critical", ended: "Ended", offline: "Offline", unknown: "Unknown" };

async function bridgeWith(results, intervalMs = 2000) {
  const bridge = new Bridge({
    port: 0,
    config: { receiver: "sls", receiver_name: "SRT Live Server", mode: "live", interval_ms: intervalMs, thresholds: DEFAULT_THRESHOLDS, fix_guide: makeFixGuide() },
    pages,
  });
  const port = await bridge.listen();
  const synth = new Synthesizer({ receiver: "sls", sourceId: "browser-check", boot: "b1", intervalMs });
  results.forEach((r, i) => {
    const step = synth.step(r, { wallMs: t0 + i * intervalMs, monoMs: i * intervalMs });
    bridge.publish(step.snapshot, step.point);
  });
  return { bridge, base: `http://127.0.0.1:${port}` };
}

// --- in-page measurements -------------------------------------------------------

/* Runs in the page. */
function measure() {
  function rgba(text) {
    const m = /rgba?\(([^)]+)\)/.exec(text);
    if (!m) return null;
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  function lum(c) {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  }
  function ratio(a, b) {
    const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
  }
  function background(el) {
    for (let e = el; e; e = e.parentElement) {
      const c = rgba(getComputedStyle(e).backgroundColor);
      if (c && c.a > 0.5) return c;
    }
    return rgba(getComputedStyle(document.documentElement).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
  }
  function contrast(el, prop = "color") {
    if (!el) return null;
    return Math.round(ratio(rgba(getComputedStyle(el)[prop]), background(el)) * 100) / 100;
  }
  const $ = (s) => document.querySelector(s);
  const shape = $("#shape svg");
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  };
  const overlap = (a, b) => a && b && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const word = box($("#word"));
  const badge = box($("#badge"));
  return {
    state: (/state-(\w+)/.exec(document.body.className) || [])[1],
    word: $("#word").textContent,
    sentence: $("#sentence").textContent,
    badge: $("#badge").textContent,
    badgeStale: $("#badge").classList.contains("stale"),
    shapeMarkup: shape ? shape.innerHTML : "",
    shapeBox: box(shape),
    shapeHidden: shape ? shape.getAttribute("aria-hidden") : null,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    wordBadgeOverlap: !!overlap(word, badge),
    contrast: {
      word: contrast($("#word")),
      sentence: contrast($("#sentence")),
      badge: contrast($("#badge")),
      shape: contrast(shape),
      numbers: contrast($("#numbers")),
    },
    sparkVisible: !!$("#spark-wrap") && !$("#spark-wrap").hidden && getComputedStyle($("#spark-wrap")).display !== "none",
    sparkTitle: $("#spark-title") ? $("#spark-title").textContent : null,
    theme: document.documentElement.getAttribute("data-theme"),
    scheme: getComputedStyle(document.documentElement).colorScheme,
  };
}

// --- the run ---------------------------------------------------------------------

const browser = await chromium.launch();
const SHAPE_MARK = { live: "<circle", warning: "M12 1.6", critical: "M7.03 1h9.94", ended: "<rect x=\"2.5\"", offline: "<rect x=\"1.5\"", unknown: "stroke-dasharray" };

async function openPage(base, url, { width, scheme, record }) {
  const context = await browser.newContext({ viewport: { width, height: 640 }, colorScheme: scheme, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const origin = new URL(base).origin;
  page.on("request", (req) => {
    const u = req.url();
    if (!u.startsWith(origin + "/") && !u.startsWith("data:")) record.external.push(u);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") record.console.push(`${msg.type()}: ${msg.text()}`);
  });
  page.on("pageerror", (error) => record.console.push(`pageerror: ${error.message}`));
  await page.goto(base + url);
  return { context, page };
}

const results = { states: {}, mod: {}, compact: {} };
for (const [state, history] of Object.entries(STATES)) {
  const { bridge, base } = await bridgeWith(history);
  try {
    for (const scheme of ["dark", "light"]) {
      for (const width of [240, 320, 400]) {
        const record = { external: [], console: [] };
        const { context, page } = await openPage(base, "/lamp.html", { width, scheme, record });
        const where = `lamp ${state} ${width}px ${scheme}`;
        try {
          await page.waitForFunction((s) => document.body.classList.contains(`state-${s}`), state, { timeout: 5000 });
        } catch {
          fail(`${where}: never showed state-${state}`);
        }
        const m = await page.evaluate(measure);
        results.states[`${state}/${width}/${scheme}`] = m;
        check(m.word === WORD[state], `${where}: word "${m.word}"`);
        check(m.shapeMarkup.includes(SHAPE_MARK[state]) && m.shapeBox && m.shapeBox.w >= 20, `${where}: its own shape, visible`);
        check(m.overflowX <= 0, `${where}: no sideways scroll (${m.overflowX}px)`);
        check(!m.wordBadgeOverlap, `${where}: word and badge don't overlap`);
        check(m.sentence.length > 10, `${where}: a sentence`);
        check(m.scheme === scheme, `${where}: ${scheme} theme applied`);
        for (const [name, value] of Object.entries(m.contrast)) {
          if (value === null || (name === "numbers" && !m.sparkVisible)) continue;
          const need = name === "shape" ? 3 : 4.5;
          check(value >= need, `${where}: ${name} contrast ${value} >= ${need}`);
        }
        if (["live", "warning", "critical"].includes(state)) check(m.sparkVisible && /Bitrate over the last/.test(m.sparkTitle), `${where}: sparkline with a text alternative`);
        if (width === 320) await page.screenshot({ path: path.join(out, `lamp-${state}-${scheme}.png`), fullPage: true });
        check(record.external.length === 0, `${where}: no external requests ${record.external.join(" ")}`);
        check(record.console.length === 0, `${where}: clean console ${record.console.join(" | ")}`);
        await context.close();
      }
    }
    // mod.html for this state, one width per theme
    for (const scheme of ["dark", "light"]) {
      const record = { external: [], console: [] };
      const { context, page } = await openPage(base, "/mod.html", { width: 400, scheme, record });
      const where = `mod ${state} 400px ${scheme}`;
      await page.waitForFunction((s) => document.body.classList.contains(`state-${s}`), state, { timeout: 5000 }).catch(() => fail(`${where}: never showed state-${state}`));
      await page.waitForFunction(() => document.querySelectorAll("#timeline li").length > 0, null, { timeout: 5000 }).catch(() => fail(`${where}: empty timeline`));
      const m = await page.evaluate(() => ({
        word: document.querySelector("#word").textContent,
        findings: [...document.querySelectorAll("#findings li")].map((li) => li.textContent.replace(/\s+/g, " ").trim()),
        timeline: [...document.querySelectorAll("#timeline li")].map((li) => li.textContent.replace(/\s+/g, " ").trim()),
        fix: document.querySelector("#fix-open").href,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        tags: [...document.querySelectorAll("#findings .tag, #timeline .tag")].map((t) => t.textContent),
        shapes: document.querySelectorAll("#findings svg.shape, #timeline svg.shape").length,
      }));
      results.mod[`${state}/${scheme}`] = m;
      check(m.word === WORD[state], `${where}: word`);
      check(m.overflowX <= 0, `${where}: no sideways scroll`);
      check(m.shapes === m.tags.length && m.tags.every((t) => t.length > 0), `${where}: every finding and event has a shape and a word`);
      check(/^https:\/\/howtoirl\.org\//.test(m.fix), `${where}: fix guide link ${m.fix}`);
      if (state === "warning") check(m.fix === "https://howtoirl.org/something-wrong#lower-bitrate", `${where}: low bitrate links its section`);
      await page.screenshot({ path: path.join(out, `mod-${state}-${scheme}.png`), fullPage: true });
      check(record.external.length === 0, `${where}: no external requests ${record.external.join(" ")}`);
      check(record.console.length === 0, `${where}: clean console ${record.console.join(" | ")}`);
      await context.close();
    }
  } finally {
    await bridge.close();
  }
}

// Keyboard and buttons on mod.html, with a warning open.
{
  const { bridge, base } = await bridgeWith(STATES.warning);
  const record = { external: [], console: [] };
  const { context, page } = await openPage(base, "/mod.html", { width: 400, scheme: "dark", record });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  try {
    await page.waitForFunction(() => document.querySelectorAll("#findings li").length > 0);
    const stops = [];
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press("Tab");
      stops.push(await page.evaluate(() => {
        const el = document.activeElement;
        const style = getComputedStyle(el);
        return {
          label: (el.id || el.getAttribute("data-focus") || el.tagName.toLowerCase()) + ": " + el.textContent.replace(/\s+/g, " ").trim(),
          ring: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2,
          inView: el.getBoundingClientRect().width > 0,
        };
      }));
    }
    results.mod.keyboard = stops;
    const labels = stops.map((s) => s.label);
    const at = (re) => labels.findIndex((l) => re.test(l));
    check(/^a: Skip to timeline/.test(labels[0]), `mod keyboard: skip link first (${labels[0]})`);
    const order = [/^fix-open/, /^fix-copy/, /^open-x_statuslamp\.transport\.low_bitrate/, /^copy-x_statuslamp\.transport\.low_bitrate/, /^copy-timeline/, /^theme/, /^lamp-link/];
    const idx = order.map(at);
    check(idx.every((v) => v > 0) && idx.every((v, i) => i === 0 || v > idx[i - 1]), `mod keyboard: header, findings, timeline, footer in order (${labels.join(" > ")})`);
    const firstCycle = stops.slice(0, idx[idx.length - 1] + 1);
    check(firstCycle.every((s) => s.ring && s.inView), `mod keyboard: a visible focus ring on every stop`);

    // Fresh page load, first Tab, Enter: the skip link.
    await page.reload();
    await page.waitForFunction(() => document.querySelectorAll("#findings li").length > 0);
    await page.keyboard.press("Tab");
    const skip = await page.evaluate(() => {
      const r = document.activeElement.getBoundingClientRect();
      return { cls: document.activeElement.className, visible: r.top >= 0 && r.height > 0 };
    });
    check(skip.cls === "skip" && skip.visible, "mod keyboard: the skip link shows when it has focus");
    await page.keyboard.press("Enter");
    const landed = await page.evaluate(() => document.activeElement.id);
    check(landed === "timeline-h", `mod keyboard: the skip link moves focus to the timeline (${landed})`);
    await page.keyboard.press("Tab");
    check(await page.evaluate(() => document.activeElement.id === "copy-timeline"), "mod keyboard: Tab after skipping continues in the timeline");

    await page.focus("#fix-copy");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("#copied").textContent.length > 0, null, { timeout: 3000 }).catch(() => {});
    const copied = await page.evaluate(async () => ({ text: await navigator.clipboard.readText().catch((e) => "ERR " + e.message), said: document.querySelector("#copied").textContent }));
    results.mod.copy = copied;
    check(copied.text === "https://howtoirl.org/something-wrong#lower-bitrate", `mod: Copy fix link copies the section link (${copied.text})`);
    check(/copied/i.test(copied.said), `mod: copying is announced ("${copied.said}")`);

    await page.focus("#copy-timeline");
    await page.keyboard.press("Space");
    const timelineText = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
    check(/\d\d:\d\d:\d\d {2}\w+ {2}/.test(timelineText) && /Live/.test(timelineText), "mod: Copy timeline copies the events as text");

    const before = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    await page.focus("#theme");
    await page.keyboard.press("Enter");
    const after = await page.evaluate(() => ({ theme: document.documentElement.getAttribute("data-theme"), label: document.querySelector("#theme").textContent }));
    check(before !== after.theme && /Theme: /.test(after.label), `mod: the theme button switches (${before} -> ${after.theme}, "${after.label}")`);

    const link = await page.evaluate(() => {
      const a = document.querySelector('#findings a[target="_blank"]');
      return a && { href: a.href, rel: a.rel, name: a.textContent.replace(/\s+/g, " ").trim() };
    });
    check(link && link.rel === "noopener noreferrer" && /^Fix guide: /.test(link.name), `mod: each finding's fix link has a name of its own (${link && link.name})`);
    check(record.external.length === 0, "mod keyboard run: no external requests");
    check(record.console.length === 0, `mod keyboard run: clean console ${record.console.join(" | ")}`);
  } finally {
    await context.close();
    await bridge.close();
  }
}

// Lamp keyboard, compact overlay mode, transparent background.
{
  const { bridge, base } = await bridgeWith(STATES.warning);
  try {
    const record = { external: [], console: [] };
    const { context, page } = await openPage(base, "/lamp.html", { width: 320, scheme: "dark", record });
    await page.waitForFunction(() => document.body.classList.contains("state-warning"));
    const stops = [];
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press("Tab");
      stops.push(await page.evaluate(() => document.activeElement.id));
    }
    check(stops.join(",") === "mod-link,theme", `lamp keyboard: Mod view, then Theme (${stops.join(",")})`);
    const announce = await page.evaluate(() => document.querySelector("#announce").textContent);
    check(/^Warning\. /.test(announce), `lamp: screen readers hear the state ("${announce}")`);
    await context.close();

    for (const scheme of ["dark", "light"]) {
      const r2 = { external: [], console: [] };
      const c = await openPage(base, "/lamp.html?compact=1&bg=transparent", { width: 240, scheme, record: r2 });
      await c.page.waitForFunction(() => document.body.classList.contains("state-warning"));
      const m = await c.page.evaluate(() => ({
        tools: getComputedStyle(document.querySelector(".tools")).display,
        spark: getComputedStyle(document.querySelector(".spark")).display,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        height: document.querySelector(".lamp").getBoundingClientRect().height,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
      results.compact[scheme] = m;
      check(m.tools === "none" && m.spark === "none", `lamp compact ${scheme}: only shape, word and sentence`);
      check(/rgba\(0, 0, 0, 0\)|transparent/.test(m.bodyBg), `lamp compact ${scheme}: transparent page for an OBS browser source`);
      check(m.height < 200 && m.overflowX <= 0, `lamp compact ${scheme}: small (${Math.round(m.height)} px tall), no sideways scroll`);
      await c.page.screenshot({ path: path.join(out, `lamp-compact-${scheme}.png`), omitBackground: true });
      check(r2.console.length === 0 && r2.external.length === 0, `lamp compact ${scheme}: clean console, no external requests`);
      await c.context.close();
    }
  } finally {
    await bridge.close();
  }
}

// A bridge that goes quiet: the lamp stops believing the last snapshot.
{
  const { bridge, base } = await bridgeWith(STATES.live, 1000);
  const record = { external: [], console: [] };
  const { context, page } = await openPage(base, "/lamp.html", { width: 320, scheme: "dark", record });
  try {
    await page.waitForFunction(() => document.body.classList.contains("state-live"));
    await page.waitForFunction(() => document.body.classList.contains("state-unknown"), null, { timeout: 12_000 });
    const m = await page.evaluate(measure);
    results.states.stale = m;
    check(m.word === "Unknown" && m.badgeStale && /^no news \d+ s$/.test(m.badge), `lamp stale bridge: Unknown, dashed badge "${m.badge}"`);
    check(/^No news from the status bridge for \d+ s\. Can't tell whether you're live\.$/.test(m.sentence), `lamp stale bridge: "${m.sentence}"`);
    check(m.contrast.badge >= 4.5, `lamp stale bridge: badge contrast ${m.contrast.badge}`);
    await page.screenshot({ path: path.join(out, "lamp-stale-bridge-dark.png"), fullPage: true });
  } finally {
    await context.close();
    await bridge.close();
  }
}

await browser.close();
writeFileSync(path.join(out, "results.json"), JSON.stringify({ browser: `chromium ${browser.version()}`, passed: passed.length, problems, checks: passed, results }, null, 2) + "\n");
for (const p of problems) console.log(`FAIL ${p}`);
console.log(`${passed.length} checks passed, ${problems.length} failed (chromium ${browser.version()}); screenshots and results.json in ${out}`);
process.exitCode = problems.length ? 1 : 0;
