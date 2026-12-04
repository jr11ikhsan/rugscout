// RugScout config — every value from env, with documented defaults.
// No secret is ever read from anywhere except process.env.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type CgEnv = "keyless" | "demo" | "pro";

function loadDotEnv(): void {
  // Minimal .env loader (no dependency): KEY=VALUE lines only, never overrides
  // variables already present in the real environment.
  const path = join(process.cwd(), ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, k, v] = m;
    if (!(k in process.env)) process.env[k] = v.replace(/^['"]|['"]$/g, "");
  }
}
loadDotEnv();

const num = (k: string, d: number): number => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && v > 0 ? v : d;
};
const boolEnv = (k: string): boolean | undefined => {
  const v = (process.env[k] ?? "").trim().toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  return undefined;
};

export const config = {
  cgEnv: ((process.env.COINGECKO_ENV ?? "keyless").trim().toLowerCase() || "keyless") as CgEnv,
  demoKey: process.env.COINGECKO_DEMO_API_KEY ?? "",
  proKey: process.env.COINGECKO_PRO_API_KEY ?? "",
  // Feature flags: explicit env wins; otherwise derived from the mode.
  // Megafilter / Top Holders are Analyst-only per CoinGecko docs — they stay OFF
  // in keyless and demo mode until a live 200 proves otherwise (see BUILD-LOG).
  hasMegafilter:
    boolEnv("HAS_MEGAFILTER") ?? ((process.env.COINGECKO_ENV ?? "keyless") === "pro"),
  hasTopHolders:
    boolEnv("HAS_TOP_HOLDERS") ?? ((process.env.COINGECKO_ENV ?? "keyless") === "pro"),
  solanaRpcUrl:
    process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
  pollMinutes: num("SCOUT_POLL_MINUTES", 5),
  maxCandidatesPerCycle: num("SCOUT_MAX_CANDIDATES_PER_CYCLE", 20),
  minReserveUsd: num("SCOUT_MIN_RESERVE_USD", 1000),
  minGtScore: num("SCOUT_MIN_GT_SCORE", 50),
  maxTop10ShareBps: num("SCOUT_MAX_TOP10_SHARE_BPS", 5000), // 50%
  port: num("SCOUT_PORT", 8787),
  dataDir: process.env.SCOUT_DATA_DIR ?? "./data",
} as const;

if (!["keyless", "demo", "pro"].includes(config.cgEnv)) {
  throw new Error(`COINGECKO_ENV must be keyless|demo|pro, got "${config.cgEnv}"`);
}
if (config.cgEnv === "demo" && !config.demoKey) {
  console.warn("[rugscout] COINGECKO_ENV=demo but no COINGECKO_DEMO_API_KEY — falling back to keyless GeckoTerminal.");
}
if (config.cgEnv === "pro" && !config.proKey) {
  console.warn("[rugscout] COINGECKO_ENV=pro but no COINGECKO_PRO_API_KEY — falling back to keyless GeckoTerminal.");
}
