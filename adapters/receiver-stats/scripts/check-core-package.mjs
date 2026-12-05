// The adapter validates every snapshot with the repository's own TypeScript
// package (packages/typescript). It is a local file dependency, so it must be
// built first. This check turns a confusing compiler error into one line.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../../../packages/typescript/dist/src/index.js", import.meta.url));
if (!existsSync(dist)) {
  console.error(
    "packages/typescript is not built yet. Run first:\n" +
      "  (cd ../../packages/typescript && npm ci && npm run build)",
  );
  process.exit(1);
}
