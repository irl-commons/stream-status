// Proof that every snapshot this adapter emits is a valid stream-status v0
// snapshot, by both implementations in this repository:
//
//   1. replays every scenario in fixtures/{sls,mediamtx,nginx}/ and writes
//      each snapshot to a file;
//   2. adds the snapshots captured from a live loopback run, if given
//      (--include DIR, as written by scripts/live-loopback.mjs);
//   3. checks each one with the TypeScript package's validate();
//   4. checks each one with tools/stream_status.py validate (unchanged);
//   5. feeds each scenario's snapshots, in order, to both reference readers
//      (TypeScript Reader and stream_status.Reader) and requires every one to
//      be accepted.
//
//   node scripts/cross-validate.mjs [--out DIR] [--include DIR]... [--python python3]
//
// Exits 1 on any failure. Needs `npm run build` first, and Python 3 with
// jsonschema for step 4.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Reader, validate } from "@irl-commons/stream-status";
import { loadScenario } from "../dist/src/scenario.js";
import { renderScenario } from "../dist/src/replay.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "..");
const repo = path.resolve(pkg, "../..");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const includes = args.flatMap((arg, i) => (arg === "--include" ? [args[i + 1]] : []));
const out = path.resolve(option("--out", path.join(process.env.TMPDIR ?? tmpdir(), "status-lamp-cross-validate")));
const python = option("--python", "python3");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

/** groups: name -> ordered list of snapshot files */
const groups = new Map();
const failures = [];

for (const receiver of ["sls", "mediamtx", "nginx"]) {
  const dir = path.join(pkg, "fixtures", receiver);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const scenario = loadScenario(path.join(dir, file));
    const name = `${receiver}/${file.replace(/\.json$/, "")}`;
    const target = path.join(out, name);
    mkdirSync(target, { recursive: true });
    const files = renderScenario(scenario).map((rendered, index) => {
      const target_file = path.join(target, `${String(index).padStart(4, "0")}.json`);
      writeFileSync(target_file, JSON.stringify(rendered.snapshot, null, 2) + "\n");
      return target_file;
    });
    groups.set(name, files);
  }
}

for (const dir of includes) {
  const absolute = path.resolve(dir);
  for (const sub of readdirSync(absolute).sort()) {
    const subdir = path.join(absolute, sub);
    if (!statSync(subdir).isDirectory()) continue;
    const files = readdirSync(subdir).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(subdir, f));
    if (files.length) groups.set(`live/${sub}`, files);
  }
}

// TypeScript: validator and reader
const tsValid = new Set();
for (const [name, files] of groups) {
  const reader = new Reader();
  files.forEach((file, index) => {
    const snapshot = JSON.parse(readFileSync(file, "utf8"));
    const errors = validate(snapshot);
    if (errors.length) failures.push(`typescript: ${path.relative(out, file)}: ${errors.join("; ")}`);
    else tsValid.add(file);
    const outcome = reader.receive(snapshot, index * 1000);
    if (outcome !== "accepted") failures.push(`typescript reader: ${name} #${index}: ${outcome}`);
  });
}

// Python: the repository's validator, unchanged, then its reference reader
const allFiles = [...groups.values()].flat();
const pyValid = new Set();
let pythonRan = false;
try {
  for (let i = 0; i < allFiles.length; i += 300) {
    const chunk = allFiles.slice(i, i + 300);
    let output;
    try {
      output = execFileSync(python, [path.join(repo, "tools/stream_status.py"), "validate", ...chunk], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      output = error.stdout ?? "";
      if (!output) throw error;
    }
    for (const line of output.split("\n")) {
      const match = /^(.*): (ok|invalid)$/.exec(line);
      if (match && match[2] === "ok") pyValid.add(match[1]);
      else if (match) failures.push(`python: ${path.relative(out, match[1])}: invalid`);
      else if (line.startsWith("  ")) failures.push(`python:   ${line.trim()}`);
    }
  }
  const readerScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(repo, "tools"))})
import stream_status
groups = json.load(sys.stdin)
bad = []
for name, files in groups.items():
    reader = stream_status.Reader()
    for index, file in enumerate(files):
        with open(file, encoding="utf-8") as handle:
            outcome = reader.receive(index * 1000, json.load(handle))
        if outcome != "accepted":
            bad.append(f"{name} #{index}: {outcome}")
print(json.dumps(bad))
`;
  const bad = JSON.parse(
    execFileSync(python, ["-c", readerScript], { input: JSON.stringify(Object.fromEntries(groups)), encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }),
  );
  for (const item of bad) failures.push(`python reader: ${item}`);
  pythonRan = true;
} catch (error) {
  failures.push(`python: could not run ${python} tools/stream_status.py (${error.message.split("\n")[0]})`);
}

// Report
const rows = [];
for (const [name, files] of groups) {
  rows.push({
    group: name,
    snapshots: files.length,
    typescript_valid: files.filter((f) => tsValid.has(f)).length,
    python_valid: files.filter((f) => pyValid.has(f)).length,
  });
}
const total = allFiles.length;
const report = {
  snapshots: total,
  typescript_valid: tsValid.size,
  python_valid: pyValid.size,
  python_ran: pythonRan,
  groups: rows,
  failures,
};
writeFileSync(path.join(out, "cross-validate.json"), JSON.stringify(report, null, 2) + "\n");

const width = Math.max(...rows.map((row) => row.group.length), 5);
console.log(`${"group".padEnd(width)}  snapshots  typescript  python`);
for (const row of rows) {
  console.log(`${row.group.padEnd(width)}  ${String(row.snapshots).padStart(9)}  ${String(row.typescript_valid).padStart(10)}  ${String(row.python_valid).padStart(6)}`);
}
console.log(`${"total".padEnd(width)}  ${String(total).padStart(9)}  ${String(tsValid.size).padStart(10)}  ${String(pyValid.size).padStart(6)}`);
for (const failure of failures.slice(0, 40)) console.log(`FAIL ${failure}`);
if (failures.length > 40) console.log(`... and ${failures.length - 40} more`);
console.log(failures.length ? `${failures.length} failures` : `all ${total} snapshots valid in TypeScript and Python, and accepted by both readers`);
console.log(`snapshots and report: ${out}`);
process.exitCode = failures.length ? 1 : 0;
