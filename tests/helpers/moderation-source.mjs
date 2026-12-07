// The moderation database layer lives in db/moderation.ts (a barrel) and
// db/moderation/*.ts (the implementation). Source-contract tests assert on the
// text of the whole layer, so this returns the barrel plus every module,
// concatenated in a stable (alphabetical) order.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export async function readModerationSource() {
  const dir = path.join(root, "db", "moderation");
  const files = (await readdir(dir)).filter((name) => name.endsWith(".ts")).sort();
  const parts = [await readFile(path.join(root, "db", "moderation.ts"), "utf8")];
  for (const name of files) parts.push(await readFile(path.join(dir, name), "utf8"));
  return parts.join("\n");
}
