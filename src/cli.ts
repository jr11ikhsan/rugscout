// RugScout CLI: scout (one autonomous cycle) | serve (dashboard + scheduler)
// refresh (watchlist prices) | brief (write today's daily brief) |
// re-review (re-run NEEDS_REVIEW tokens) | smart-money (G1 backfill: enrich
// PASS tokens with top traders + wallet PnL, PASS-only, downgrade-only) |
// liquidity-watch (G4 backfill/monitor: re-measure liquidity events for
// PASS tokens, re-assess on a level change, PASS-only) |
// outcome (G19: +24h outcome for every mint that ever PASSed — read-only
// on scores/verdicts, idempotent) |
// snapshot (G10: regenerate the daily static Pages snapshot from the live
// DB — public/index.html, deployed to the gh-pages branch, which is what
// GitHub Pages serves (NOT master); static HTML only,
// leak-checked after every run).
import { config } from "./config.js";
import { coingecko } from "./coingecko.js";
import * as db from "./db.js";
import { runCycle, refreshWatchlistPrices, reReviewStale, enrichPassTokens, refreshLiquidityForPassTokens } from "./agent.js";
import { runOutcomeCheck } from "./outcome.js";
import { writeSnapshot } from "./snapshot.js";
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
      // G4 monitor: re-measure liquidity for PASS tokens after each cycle
      // (NOT inside runCycle — its contract stays unchanged). Cheap when
      // stable (2 calls per PASS token); re-assesses only on a level change.
      const liq = await refreshLiquidityForPassTokens();
      console.log(
        `[rugscout] liquidity watch: reviewed=${liq.reviewed} watch=${liq.watch} danger=${liq.danger} ` +
          `migrated=${liq.migrated} unavailable=${liq.unavailable} flipped=${liq.flipped} errors=${liq.errors.length}`,
      );
      for (const e of liq.errors) console.warn(`  ! ${e}`);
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

async function doLiquidityWatch(): Promise<void> {
  db.openDb();
  console.log("[rugscout] re-measuring liquidity events for PASS tokens (G4 monitor)…");
  const r = await refreshLiquidityForPassTokens();
  console.log(
    `[rugscout] liquidity-watch done: reviewed=${r.reviewed} enriched=${r.enriched} watch=${r.watch} ` +
      `danger=${r.danger} migrated=${r.migrated} unavailable=${r.unavailable} flipped=${r.flipped} errors=${r.errors.length}`,
  );
  for (const e of r.errors) console.warn(`  ! ${e}`);
  const watchlist = db.listWatchlist().filter((t) => t.verdict === "PASS" || t.liquidity !== null);
  for (const t of watchlist) {
    if (t.liquidity) console.log(`  ${t.symbol ?? t.mint.slice(0, 12)}… ${t.verdict} ${t.score === null ? "no-score" : `${t.score}/100`} — ${t.liquidity.level}: ${t.liquidity.text}`);
  }
}

async function doOutcome(): Promise<void> {
  db.openDb();
  console.log("[rugscout] computing +24h outcomes for every mint that ever PASSed (read-only on scores/verdicts)…");
  const r = await runOutcomeCheck();
  console.log(
    `[rugscout] outcome done: reviewed=${r.reviewed} RUN=${r.run} RUG=${r.rug} PENDING=${r.pending} ` +
      `UNKNOWN=${r.unknown} inserted=${r.inserted} updated=${r.updated} kept=${r.kept} errors=${r.errors.length} credits=${r.creditsUsed}`,
  );
  console.log(`[rugscout] verdicts before=${JSON.stringify(r.verdictsBefore)} after=${JSON.stringify(r.verdictsAfter)} (global counts can move under a live serve loop — the flip check is per reviewed mint)`);
  console.log(`[rugscout] verdict flips on reviewed mints: ${r.verdictFlips.length === 0 ? "0 (none — outcome tracking never flips a verdict)" : r.verdictFlips.join("; ")}`);
  for (const row of r.rows) {
    console.log(`  ${row.outcome}${row.final ? "" : " (early)"} ${row.mint.slice(0, 12)}… decided=${row.decidedAt} due=${row.dueAt} lead=${row.leadTimeMinutes === null ? "n/a" : `${row.leadTimeMinutes} min`} — ${row.notes}`);
  }
  for (const e of r.errors) console.warn(`  ! ${e}`);
}

async function doSnapshot(): Promise<void> {
  db.openDb();
  console.log("[rugscout] generating daily Pages snapshot from the live DB (static HTML only, no API calls)…");
  const r = writeSnapshot();
  console.log(
    `[rugscout] snapshot written: ${r.path} (${r.bytes} bytes, generated ${r.generatedAt})`,
  );
  console.log(
    `[rugscout] cycles=${r.cycles} tokens=${r.tokens} decisions=${r.decisions} PASS-live=${r.passLive} FAIL=${r.fail} NEEDS_REVIEW=${r.needsReview} CONFLICT=${r.conflicts} outcomes=${r.outcomes} ${JSON.stringify(r.outcomeCounts)}`,
  );
}

if (cmd === "scout") {
  await doScout();
} else if (cmd === "re-review") {
  await doReReview();
} else if (cmd === "smart-money") {
  await doSmartMoney();
} else if (cmd === "liquidity-watch") {
  await doLiquidityWatch();
} else if (cmd === "outcome") {
  await doOutcome();
} else if (cmd === "snapshot") {
  await doSnapshot();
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
  console.error(`unknown command: ${cmd}\nusage: scout | serve | refresh | brief | re-review | smart-money | liquidity-watch | outcome | snapshot`);
  process.exit(1);
}
