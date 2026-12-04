// RugScout probe — one-shot availability check for the Analyst-only
// endpoints (Megafilter + Top Holders). Prints ONLY the HTTP status and a
// one-line verdict per endpoint (200 = available, 403 = locked, 429 =
// rate-limited). The API key VALUE is never printed, logged or stored by
// this script — it only checks whether a key is configured at all.
//   no key configured  -> "no key — keyless mode", exit 0
//   key configured     -> one Megafilter call + one Top Holders call, exit 0
//                         (a 403 is an ANSWER, not a failure)
//   transport failure  -> exit 1
// Usage: npm run probe
import { config } from "./config.js";
import { coingecko } from "./coingecko.js";

// A real, long-lived token from the M0 live tests — used only as a probe
// target for the top_holders endpoint (availability is what is measured).
const PROBE_MINT = "J6EkHAWdTtVjBBmTXzr3JS5mCvtJcb3EjKqSu7R4pump";

function statusOf(err: unknown): number | null {
  const m = /CoinGecko (\d{3})/.exec((err as Error).message ?? "");
  return m ? Number(m[1]) : null;
}

function verdict(label: string, status: number | null, err: unknown): void {
  if (status === 200) console.log(`${label}: HTTP 200 — available`);
  else if (status === 403) console.log(`${label}: HTTP 403 — locked (Analyst-only / key lacks access)`);
  else if (status === 429) console.log(`${label}: HTTP 429 — rate-limited, retry later`);
  else if (status !== null) console.log(`${label}: HTTP ${status} — ${(err as Error).message.slice(0, 120)}`);
  else console.log(`${label}: no HTTP status — ${(err as Error).message.slice(0, 120)}`);
}

async function main(): Promise<number> {
  const hasKey =
    (config.cgEnv === "demo" && Boolean(config.demoKey)) ||
    (config.cgEnv === "pro" && Boolean(config.proKey));
  if (!hasKey) {
    console.log(`no key — keyless mode (COINGECKO_ENV=${config.cgEnv}); Megafilter + Top Holders untested, run again after the Analyst key arrives.`);
    return 0;
  }
  console.log(`[probe] mode=${coingecko.mode} — testing Analyst endpoints once each (key value never printed).`);

  let transportFailed = false;
  try {
    // Documented param names (same as agent.ts): pool_created_hour_max.
    await coingecko.megafilter({ sort: "pool_created_at_desc", pool_created_hour_max: 24 }, { bypassFlag: true });
    verdict("megafilter", 200, null);
  } catch (err) {
    const s = statusOf(err);
    if (s === null) transportFailed = true;
    verdict("megafilter", s, err);
  }
  try {
    await coingecko.topHolders(PROBE_MINT, { bypassFlag: true });
    verdict("top_holders", 200, null);
  } catch (err) {
    const s = statusOf(err);
    if (s === null) transportFailed = true;
    verdict("top_holders", s, err);
  }
  console.log("[probe] done.");
  return transportFailed ? 1 : 0;
}

process.exit(await main());
