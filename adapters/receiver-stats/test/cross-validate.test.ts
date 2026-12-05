// The proof the README quotes: every replayed snapshot is valid by the
// unmodified Python validator (tools/stream_status.py) as well as by the
// TypeScript package, and both reference readers accept them in order.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PKG, havePython } from "./helpers.js";

test("cross-validate: TypeScript and Python agree every snapshot is valid", { skip: !havePython() && "python3 with jsonschema is not installed", timeout: 120_000 }, () => {
  const out = mkdtempSync(path.join(os.tmpdir(), "status-lamp-xv-"));
  try {
    execFileSync(process.execPath, [path.join(PKG, "scripts/cross-validate.mjs"), "--out", out], { stdio: "pipe" });
    const report = JSON.parse(readFileSync(path.join(out, "cross-validate.json"), "utf8"));
    assert.equal(report.python_ran, true);
    assert.deepEqual(report.failures, []);
    assert.ok(report.snapshots > 1000, `${report.snapshots} snapshots`);
    assert.equal(report.typescript_valid, report.snapshots);
    assert.equal(report.python_valid, report.snapshots);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
