// RugScout CLI: scout (one autonomous cycle) | serve (dashboard + scheduler)
// refresh (watchlist prices) | brief (write today's daily brief) |
// re-review (re-run NEEDS_REVIEW tokens) | smart-money (G1 backfill: enrich
// PASS tokens with top traders + wallet PnL, PASS-only, downgrade-only).
import { config } from "./config.js";
import { coingecko } from "./coingecko.js";
import * as db from "./db.js";
import { runCycle, refreshWatchlistPrices, reReviewStale, enrichPassTokens } from "./agent.js";
import { writeBrief } from "./brief.js";
import { startServer } from "./server.js";

const cmd = process.argv[2] ?? "serve";

function printCycle(r: Awaited<ReturnType<typeof runCycle>>): void {
  console.log(
    `[cycle ${r.cycleId}] mode=${r.mode} discovered=${r.discovered} candidates=${r.candidates} ` +
      `PASS=${r.passed} FAIL=${r.failed} CONFLICT=${r.conflicts} NEEDS_REVIEW=${r.needsReview} ` +
      `skipped=${r.skippedAlreadyAssessed} credits=${r.creditsUsed}`,
  );
  for (const a of r.assessments) {
    console.log(`  ${a.verdict} ${a.score === null ? "no-score" : `${a.score}/100`} ${a.mint.slice(0, 12)}… — ${a.reasons[0]}`);
  }
  for (const e of r.errors) console.warn(`  ! ${e}`);
}

async function doScout(): Promise<void> {
  db.openDb();
  console.log(`[rugscout] starting cycle (mode=${coingecko.mode}, megafilter=${coingecko.hasMegafilter}, topHolders=${coingecko.hasTopHolders})`);
  const r = await runCycle();
  printCycle(r);
  const brief = writeBrief();
  console.log(`[rugscout] brief written: ${brief.path}`);
}

async function doServe(): Promise<void> {
  startServer();
  // Autonomous loop: scout on a schedule, brief after every cycle.
  const loop = async (): Promise<void> => {
    try {
      const r = await runCycle();
      printCycle(r);
      writeBrief();
    } catch (err) {
      console.error(`[rugscout] cycle failed: ${(err as Error).message}`);
    }
  };
  console.log(`[rugscout] scheduler on: cycle every ${config.pollMinutes} min, brief after each cycle.`);
  setTimeout(loop, 5_000); // first cycle 5s after start so the dashboard loads fast
  setInterval(loop, config.pollMinutes * 60_000);
  // Price refresh runs on its own slower cadence between cycles.
  setInterval(() => {
    refreshWatchlistPrices()
      .then((r) => console.log(`[rugscout] price refresh: ${r.updated} tokens`))
      .catch((err) => console.error(`[rugscout] price refresh failed: ${(err as Error).message}`));
  }, config.pollMinutes * 60_000);
}

async function doReReview(): Promise<void> {
  db.openDb();
  console.log("[rugscout] re-reviewing all NEEDS_REVIEW tokens with the current pipeline…");
  const r = await reReviewStale();
  const byVerdict: Record<string, number> = {};
  for (const a of r.converted) byVerdict[a.verdict] = (byVerdict[a.verdict] ?? 0) + 1;
  console.log(`[rugscout] re-review done: reviewed=${r.reviewed} ${JSON.stringify(byVerdict)} errors=${r.errors.length}`);
  for (const a of r.converted) {
    console.log(`  ${a.verdict} ${a.score === null ? "no-score" : `${a.score}/100`} ${a.mint.slice(0, 12)}… — ${a.reasons[0]}`);
  }
  for (const e of r.errors) console.warn(`  ! ${e}`);
}

async function doSmartMoney(): Promise<void> {
  db.openDb();
  console.log("[rugscout] enriching PASS tokens with smart money (top traders + wallet PnL, PASS-only, downgrade-only)…");
  const r = await enrichPassTokens();
  console.log(`[rugscout] smart-money done: reviewed=${r.reviewed} enriched=${r.enriched} flipped=${r.flipped} errors=${r.errors.length}`);
  for (const e of r.errors) console.warn(`  ! ${e}`);
}

if (cmd === "scout") {
  await doScout();
} else if (cmd === "re-review") {
  await doReReview();
} else if (cmd === "smart-money") {
  await doSmartMoney();
} else if (cmd === "serve") {
  await doServe();
} else if (cmd === "refresh") {
  db.openDb();
  console.log(await refreshWatchlistPrices());
} else if (cmd === "brief") {
  db.openDb();
  const b = writeBrief();
  console.log(`[rugscout] brief written: ${b.path}`);
  console.log(JSON.stringify(b.summary, null, 2));
} else {
  console.error(`unknown command: ${cmd}\nusage: scout | serve | refresh | brief | re-review | smart-money`);
  process.exit(1);
}
