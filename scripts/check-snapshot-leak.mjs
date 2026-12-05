// Leak check for the G10 Pages snapshot (scripts/check-snapshot-leak.mjs).
// Reads .env values PROGRAMMATICALLY and asserts that NOT ONE of them
// appears in public/index.html. Prints only key NAMES + PASS/FAIL —
// NEVER a secret value. Exit 0 = clean, 1 = leak (fail the snapshot run).
//
// Scope: only keys that can hold a secret (*KEY* / *TOKEN* / *SECRET* /
// *PASSWORD* / *PRIVATE*) with a value of >= 8 chars. Public config such
// as SOLANA_RPC_URL (a public endpoint) and COINGECKO_ENV ("pro") are NOT
// secrets and are excluded by design — the snapshot never prints them
// anyway, but the check must not false-positive on public values.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const ENV_PATH = join(ROOT, ".env");
const HTML_PATH = join(ROOT, "public", "index.html");

const SECRET_KEY = /(KEY|TOKEN|SECRET|PASSWORD|PRIVATE)/i;

const secrets = [];
if (existsSync(ENV_PATH)) {
  for (const line of readFileSync(ENV_PATH, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const [, key, raw] = m;
    const value = raw.replace(/^['"]|['"]$/g, "");
    if (!SECRET_KEY.test(key)) continue; // public config, not a secret
    if (value.length < 8) continue; // too short to be a key; also avoids false positives
    secrets.push({ key, value });
  }
}

if (!existsSync(HTML_PATH)) {
  console.error(`FAIL: snapshot not found: ${HTML_PATH} (run npm run snapshot first)`);
  process.exit(1);
}
const html = readFileSync(HTML_PATH, "utf8");

let leaked = [];
for (const { key, value } of secrets) {
  if (html.includes(value)) leaked.push(key);
  // Also catch a key embedded with its common separators stripped (defensive).
  const compact = value.replace(/[-_]/g, "");
  if (compact.length >= 12 && compact !== value && html.includes(compact)) leaked.push(`${key} (compact)`);
}

console.log(`[leak-check] secret keys checked: ${secrets.length} (${secrets.map((s) => s.key).join(", ") || "none"})`);
console.log(`[leak-check] snapshot bytes: ${html.length}`);
if (leaked.length > 0) {
  console.error(`FAIL: ${leaked.length} secret value(s) found in public/index.html: ${leaked.join(", ")} — fix the generator before committing.`);
  process.exit(1);
}
console.log("PASS: no .env secret value appears in public/index.html");
