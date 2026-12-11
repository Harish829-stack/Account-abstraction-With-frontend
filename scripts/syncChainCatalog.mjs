// Copies packages/chains/chain-catalog.json into every service so each one can run (and be
// containerised) on its own. Usage: node scripts/syncChainCatalog.mjs [--check]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "packages/chains/chain-catalog.json");
const targets = [
  "frontend/src/config/chain-catalog.json",
  "apps/backend/src/config/chain-catalog.json",
  "chatbot-server/chain-catalog.json",
  "chatbot-server/financial/config/chain-catalog.json",
];
const content = fs.readFileSync(source, "utf8");
const check = process.argv.includes("--check");
let stale = 0;
for (const rel of targets) {
  const file = path.join(root, rel);
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current === content) continue;
  if (check) { console.error(`out of date: ${rel}`); stale++; continue; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  console.log(`updated ${rel}`);
}
if (check && stale) process.exit(1);
