// Finds the built lamp and mod pages (ui/*.html) next to the package, from
// dist/src/ (Node) or src/ (Bun running the TypeScript directly).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "./server.js";

/** The package root: the nearest parent folder with ui/lamp.html. */
export function packageRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i += 1) {
    if (existsSync(path.join(dir, "ui", "lamp.html"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("can't find ui/lamp.html; run `npm run ui` in adapters/receiver-stats");
}

export function cspOf(html: string): string {
  const match = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html);
  if (!match) throw new Error("page has no Content-Security-Policy meta tag");
  return match[1]!;
}

export function loadPage(name: "lamp" | "mod", root = packageRoot()): Page {
  const html = readFileSync(path.join(root, "ui", `${name}.html`), "utf8");
  return { html, csp: cspOf(html) };
}
