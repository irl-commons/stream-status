import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

/** adapters/receiver-stats, from dist/test/. */
export const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const REPO = path.resolve(PKG, "../..");

export function payload(name: string): string {
  return readFileSync(path.join(PKG, "fixtures/payloads", name), "utf8");
}

export function payloadJson(name: string): unknown {
  return JSON.parse(payload(name));
}

export function scenarioFiles(): string[] {
  const files: string[] = [];
  for (const dir of ["sls", "mediamtx", "nginx"]) {
    for (const file of readdirSync(path.join(PKG, "fixtures", dir)).sort()) {
      if (file.endsWith(".json")) files.push(path.join(PKG, "fixtures", dir, file));
    }
  }
  return files;
}

/** The built pages' shared core (ui/src/core.js with the registry filled in), loaded the way a browser would. */
export function loadCore(): any {
  const html = readFileSync(path.join(PKG, "ui/lamp.html"), "utf8");
  const first = /<script>([\s\S]*?)<\/script>/.exec(html);
  if (!first) throw new Error("no inline script in ui/lamp.html");
  const context: Record<string, unknown> = {};
  vm.createContext(context);
  vm.runInContext(first[1]!, context);
  return context.StatusLamp;
}

let pythonOk: boolean | undefined;
/** Python 3 with jsonschema, as tools/stream_status.py needs. */
export function havePython(): boolean {
  if (pythonOk === undefined) {
    try {
      execFileSync("python3", ["-c", "import jsonschema"], { stdio: "ignore" });
      pythonOk = true;
    } catch {
      pythonOk = false;
    }
  }
  return pythonOk;
}

/** Strings that must never reach a snapshot: stream names, keys, addresses. */
export const PRIVATE = ["feed1", "publish/live", "live_8f3a2c9e1d", "203.0.113", "198.51.100", "192.0.2.", "127.0.0.1", "backup"];

export function leaks(value: unknown): string[] {
  const text = JSON.stringify(value);
  return PRIVATE.filter((needle) => text.includes(needle));
}

export const at = (t: number) => ({ wallMs: Date.parse("2026-11-14T21:00:00Z") + t, monoMs: t });
