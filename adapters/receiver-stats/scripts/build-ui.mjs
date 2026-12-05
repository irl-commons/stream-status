// Builds ui/lamp.html and ui/mod.html from ui/src/: each page becomes one
// self-contained file (no CDN, no external file), with a Content-Security-Policy
// that allows exactly its own inline script and style blocks (by hash) and no
// other source of code, styles, images or fonts.
//
//   node scripts/build-ui.mjs           write the pages
//   node scripts/build-ui.mjs --check   fail if they are out of date
//
// Needs `npm run build` first (it reads the default fix-guide links from dist/).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const read = (relative) => readFileSync(at(relative), "utf8");
const { DEFAULT_FIX_GUIDE } = await import("../dist/src/fix-guide.js");

const registry = Object.fromEntries(JSON.parse(read("../../../codes/v0.json")).codes.map((entry) => [entry.code, entry.plain_name]));

function swap(text, marker, value) {
  if (!text.includes(marker)) throw new Error(`marker ${marker} missing`);
  return text.split(marker).join(value);
}

let core = read("../ui/src/core.js");
core = swap(core, "/*@REGISTRY@*/ {}", JSON.stringify(registry));
core = swap(core, '/*@FIX_GUIDE@*/ { default: "https://howtoirl.org/fix", codes: {} }', JSON.stringify(DEFAULT_FIX_GUIDE));
const page = read("../ui/src/page.js");
const base = read("../ui/src/base.css");

const sha = (text) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

export function buildPage(name) {
  let html = read(`../ui/src/${name}.src.html`);
  html = swap(html, "/*@BASE@*/", base);
  html = swap(html, "/*@CORE@*/", core);
  html = swap(html, "/*@PAGE@*/", page);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => sha(m[1]));
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => sha(m[1]));
  if (/<script\s[^>]*src=|<link\s|@import|url\(\s*['"]?(?:https?:)?\/\//i.test(html)) throw new Error(`${name}: external resource reference`);
  const csp = [
    "default-src 'none'",
    `script-src ${scripts.join(" ")}`,
    `style-src ${styles.join(" ")}`,
    "img-src data:",
    "connect-src 'self' http: https:",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
  html = swap(html, "@CSP@", csp);
  html = html.replace("<!doctype html>\n", `<!doctype html>\n<!-- Built from ui/src/${name}.src.html by scripts/build-ui.mjs. Edit the sources, then run: npm run ui -->\n`);
  return html;
}

const check = process.argv.includes("--check");
let stale = 0;
for (const name of ["lamp", "mod"]) {
  const html = buildPage(name);
  const target = at(`../ui/${name}.html`);
  if (check) {
    let current = "";
    try {
      current = readFileSync(target, "utf8");
    } catch {}
    if (current !== html) {
      console.error(`out of date: ui/${name}.html`);
      stale += 1;
    }
  } else {
    writeFileSync(target, html);
    console.log(`wrote ui/${name}.html (${Buffer.byteLength(html)} bytes)`);
  }
}
if (check && stale) {
  console.error("run: npm run ui");
  process.exit(1);
}
if (check) console.log("ui pages are up to date");
