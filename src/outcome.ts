// G19 — outcome tracking +24h (answer to Gorustt's outcome tracking).
// Measures what actually happened to each PASS verdict 24h later.
// This module NEVER touches scores or verdicts: it only reads decisions /
// tokens / liquidity_events and writes the `outcomes` table. Verdict
// counts before/after a run are compared and reported (must be 0 flips).
//
// Definitions (adapted honestly from Gorustt, §1.2 INTEL-PESAING-UPDATE):
//   RUN  = token still alive/trading at +24h after the verdict. Two early
//          forms exist and are flagged final=0 until the window elapses:
//          RUN (migrated) — assessed pool drained but the token lives in
//          another pool with reserve >= $1,000 (migration, NOT a rug);
//          RUN (early) — before +24h, token demonstrably alive + trading
//          (live-pool reserve >= $1,000 AND 24h volume > 0).
//   RUG  = within 24h after the verdict, price -80% OR liquidity -70%
//          (Gorustt thresholds), with NO other live pool >= $1,000.
//          A RUG is terminal: once observed it is final even before +24h.
//          LEAD TIME = first rug-signal time minus verdict time. It may be
//          NEGATIVE — the rug happened BEFORE the verdict was issued
//          (Lucy: drain 12:04:37Z, verdict 16:40:07Z). That is recorded
//          as-is, never hidden: the verdict was issued on an already-dead
//          token, which is exactly the failure G4 was built to catch.
//   PENDING  = +24h not reached yet and no terminal signal observed.
//   UNKNOWN  = not enough data to decide, with the reason (never invent
//          a number to fill the gap).
// Thresholds: PRICE_RUG_PCT = -0.80, RESERVE_RUG_PCT = -0.70,
// MIGRATED_MIN_RESERVE_USD = 1000 (same guard as G4).
import { coingecko } from "./coingecko.js";
import * as db from "./db.js";

export const OUTCOME_WINDOW_MS = 24 * 3600 * 1000;
export const PRICE_RUG_PCT = -0.8;
export const RESERVE_RUG_PCT = -0.7;
export const MIGRATED_MIN_RESERVE_USD = 1000;

export interface OutcomeInput {
  decidedAt: string;
  now: string;
  /** Price change verdict -> check, as a fraction (e.g. -0.82). Null when either price is unknown. */
  priceChgPct: number | null;
  /** Reserve change verdict -> check, as a fraction. Null when either reserve is unknown. */
  reserveChgPct: number | null;
  /** Share of the pool's recent peak liquidity removed in one drain event (0..1). Null when no drain measured. */
  drainShareOfPeak: number | null;
  /** Timestamp of the first rug signal (drain event, or first candle at/below -80%). Null when unknown. */
  rugSignalAt: string | null;
  /** Another live pool with reserve >= $1,000 exists. */
  migrated: boolean;
  /** Token demonstrably alive + trading now (live-pool reserve >= $1,000 AND 24h volume > 0 AND price present). */
  aliveTrading: boolean;
  /** At least one usable measurement exists (price, reserve, G4 row, or pool list). */
  hasData: boolean;
}

export interface ClassifiedOutcome {
  outcome: db.OutcomeValue;
  final: boolean;
  reason: string;
}

/** Pure classifier — every branch is covered by /tmp/test-g19.mjs. */
export function classifyOutcome(input: OutcomeInput): ClassifiedOutcome {
  const decidedMs = Date.parse(input.decidedAt);
  const nowMs = Date.parse(input.now);
  const windowElapsed = nowMs >= decidedMs + OUTCOME_WINDOW_MS;
  if (!input.hasData) {
    return { outcome: "UNKNOWN", final: false, reason: "no usable measurement (no price, no reserve, no liquidity row, no pool list)" };
  }
  // Migration guard FIRST (same order as G4): a drained pool is a rug ONLY
  // if the token has no other live pool.
  if (input.migrated) {
    return {
      outcome: "RUN",
      final: windowElapsed,
      reason: windowElapsed
        ? "migrated: assessed pool drained but token alive in another pool >= $1,000 at +24h"
        : "migrated (early): assessed pool drained but token alive in another pool >= $1,000; re-confirmed at +24h",
    };
  }
  // Rug signals — terminal, final even before +24h.
  if (input.drainShareOfPeak !== null && input.drainShareOfPeak >= 0.7) {
    return {
      outcome: "RUG",
      final: true,
      reason: `drain ${Math.round(input.drainShareOfPeak * 1000) / 10}% of peak liquidity (>= 70%), no other live pool`,
    };
  }
  if (input.priceChgPct !== null && input.priceChgPct <= PRICE_RUG_PCT) {
    return {
      outcome: "RUG",
      final: true,
      reason: `price ${Math.round(input.priceChgPct * 1000) / 10}% vs verdict (<= -80%), no other live pool`,
    };
  }
  if (input.reserveChgPct !== null && input.reserveChgPct <= RESERVE_RUG_PCT) {
    return {
      outcome: "RUG",
      final: true,
      reason: `reserve ${Math.round(input.reserveChgPct * 1000) / 10}% vs verdict (<= -70%), no other live pool`,
    };
  }
  if (windowElapsed) {
    return { outcome: "RUN", final: true, reason: "alive at +24h, no rug signal" };
  }
  if (input.aliveTrading) {
    return { outcome: "RUN", final: false, reason: "alive + trading at check (early: +24h not yet reached, re-confirmed at +24h)" };
  }
  return { outcome: "PENDING", final: false, reason: "+24h not yet reached and no terminal signal" };
}

/** Lead time in minutes (1 decimal), verdict -> first rug signal. Negative when the rug predates the verdict. */
export function leadTimeMinutes(decidedAt: string, rugSignalAt: string | null): number | null {
  if (!rugSignalAt) return null;
  return Math.round(((Date.parse(rugSignalAt) - Date.parse(decidedAt)) / 60000) * 10) / 10;
}

const pct = (after: number | null, before: number | null): number | null => {
  if (after === null || before === null || before === 0) return null;
  return (after - before) / before;
};

/**
 * Last BUY trade at/before `at` (trades are newest-first from the API;
 * sorted defensively). BUYS ONLY — verified live 5 Dec 2026:
 * `price_to_in_usd` on a SELL is the price of the token RECEIVED
 * (the quote token, e.g. SOL ~$64–67), NOT the base token. Using sells
 * read PIXWOL's verdict price as $67.18 (SOL) instead of $0.0000029
 * and fake-RUGed it -100%. Buys carry the base-token price.
 */
export function lastTradeBefore(
  trades: Array<{ kind: string; block_timestamp: string; price_to_in_usd: string | null }>,
  at: string,
): number | null {
  const atMs = Date.parse(at);
  const sorted = [...trades].sort((a, b) => Date.parse(a.block_timestamp) - Date.parse(b.block_timestamp));
  let price: number | null = null;
  for (const t of sorted) {
    if (Date.parse(t.block_timestamp) > atMs) break;
    if (t.kind !== "buy") continue;
    if (t.price_to_in_usd !== null && t.price_to_in_usd !== "") {
      const n = Number(t.price_to_in_usd);
      if (Number.isFinite(n)) price = n;
    }
  }
  return price;
}

/** Close of the last candle starting at/before `at` (candles are newest-first; sorted defensively). */
export function lastCandleCloseBefore(candles: number[][], at: string): number | null {
  const atMs = Date.parse(at);
  const sorted = [...candles].sort((a, b) => a[0] - b[0]);
  let close: number | null = null;
  for (const c of sorted) {
    if (c[0] * 1000 > atMs) break;
    if (typeof c[4] === "number" && Number.isFinite(c[4])) close = c[4];
  }
  return close;
}

/**
 * Price at `at` from HOURLY candles. If the last candle's hour CONTAINS
 * `at`, its OPEN is used — the close is contaminated by anything that
 * happened later in that hour (Seter: the 16:00 candle closes at
 * $2.6e-9 because the drain hit at 16:57, eleven minutes AFTER the
 * 16:46 verdict; the open, $0.000103, is the verdict-time price).
 * If the last candle ends before `at`, its CLOSE is the last traded price.
 */
export function priceFromHourCandles(candles: number[][], at: string): number | null {
  const atMs = Date.parse(at);
  const sorted = [...candles].sort((a, b) => a[0] - b[0]);
  let last: number[] | null = null;
  for (const c of sorted) {
    if (c[0] * 1000 > atMs) break;
    last = c;
  }
  if (!last) return null;
  const containsVerdict = atMs < last[0] * 1000 + 3600_000;
  const v = containsVerdict ? last[1] : last[4];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** First hourly candle at/after `at` whose close is <= `threshold`. */
function firstCandleAtOrBelow(candles: number[][], at: string, threshold: number): string | null {
  const atMs = Date.parse(at);
  const sorted = [...candles].sort((a, b) => a[0] - b[0]);
  for (const c of sorted) {
    if (c[0] * 1000 < atMs) continue;
    if (typeof c[4] === "number" && c[4] <= threshold) return new Date(c[0] * 1000).toISOString();
  }
  return null;
}

export interface OutcomeRunResult {
  reviewed: number;
  run: number;
  rug: number;
  pending: number;
  unknown: number;
  inserted: number;
  updated: number;
  kept: number;
  errors: string[];
  verdictsBefore: Record<string, number>;
  verdictsAfter: Record<string, number>;
  /** Verdicts of the reviewed mints, before vs after — the flip check that
   *  matters. Global counts move under a live serve loop (a cycle can add
   *  a token mid-run), so they are reported only as context. */
  verdictFlips: string[];
  creditsUsed: number;
  rows: db.OutcomeRow[];
}

/** $ formatting that keeps dust readable: $0.0056, not $0.01. */
export function fmtUsd(v: number | null): string {
  if (v === null) return "n/a";
  if (v === 0) return "$0";
  if (Math.abs(v) < 1) return `$${v.toFixed(4)}`;
  if (Math.abs(v) < 1000) return `$${v.toFixed(2)}`;
  return `$${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/**
 * Compute outcomes for every mint that ever PASSed. Final rows (RUG, or
 * RUN with the window elapsed) are not re-fetched; PENDING and early-RUN
 * rows are recomputed. Idempotent: re-running changes nothing for final
 * rows. Writes ONLY the `outcomes` table (+ calls_log audit) — scores
 * and verdicts are never touched; the caller reports verdictsBefore vs
 * verdictsAfter (must be identical).
 */
export async function runOutcomeCheck(): Promise<OutcomeRunResult> {
  db.openDb();
  const verdictsBefore = db.verdictCounts();
  const everPass = db.listEverPass();
  // Per-mint verdict snapshot: the only flip check that is meaningful
  // while serve runs concurrently (global counts can move mid-run).
  const mintVerdictBefore = new Map<string, string | null>(
    everPass.map((p) => [p.mint, db.getToken(p.mint)?.verdict ?? null]),
  );
  const counts = { run: 0, rug: 0, pending: 0, unknown: 0, inserted: 0, updated: 0, kept: 0 };
  const errors: string[] = [];
  const rows: db.OutcomeRow[] = [];
  const callsBefore = coingecko.callLog.length;
  const now = new Date().toISOString();

  for (const p of everPass) {
    try {
      const prev = db.getOutcome(p.mint);
      if (prev && prev.final) {
        rows.push(prev);
        if (prev.outcome === "RUN") counts.run += 1;
        if (prev.outcome === "RUG") counts.rug += 1;
        if (prev.outcome === "UNKNOWN") counts.unknown += 1;
        continue; // final: nothing to re-measure
      }
      if (!p.poolAddress) {
        errors.push(`${p.mint}: no pool address stored`);
        continue;
      }
      const dueAt = new Date(Date.parse(p.decidedAt) + OUTCOME_WINDOW_MS).toISOString();
      const liq = db.getLiquidity(p.mint);
      // Largest remove event (verbatim from the stored G4 events): its
      // timestamp is the rug-signal time; `latestRemoveAt` alone is the
      // LATEST remove, which need not be the largest on multi-event pools.
      const liqEvents = liq ? db.getLiquidityEvents(p.mint) : [];
      const removes = liqEvents.filter((e) => e.kind === "remove" && e.volumeUsd !== null);
      const largestRemoveEvent = removes.length > 0
        ? removes.reduce((a, b) => ((b.volumeUsd ?? 0) > (a.volumeUsd ?? 0) ? b : a))
        : null;
      const largestRemoveAt = largestRemoveEvent?.blockTimestamp ?? liq?.latestRemoveAt ?? null;
      const token = db.getToken(p.mint);
      const name = token?.name ?? token?.symbol ?? p.mint.slice(0, 12);

      // --- fresh evidence (all calls are logged under cycle id "outcome")
      const pools = await coingecko.tokenPools(p.mint);
      const assessedPool = pools.value.find((x) => x.address === p.poolAddress);
      const others = pools.value.filter((x) => x.address !== p.poolAddress && (x.reserveUsd ?? 0) >= MIGRATED_MIN_RESERVE_USD);
      const livePool = others.length > 0
        ? others.reduce((a, b) => ((b.reserveUsd ?? 0) > (a.reserveUsd ?? 0) ? b : a))
        : (assessedPool ?? pools.value[0]);
      const info = await coingecko.poolInfo(livePool.address);
      const assessedInfo = livePool.address === p.poolAddress ? info : await coingecko.poolInfo(p.poolAddress);
      let ohlcv: Awaited<ReturnType<typeof coingecko.poolOhlcv>> | null = null;
      let trades: Awaited<ReturnType<typeof coingecko.poolTrades>> | null = null;
      try { ohlcv = await coingecko.poolOhlcv(p.poolAddress, "hour", 48); } catch { ohlcv = null; }
      try { trades = await coingecko.poolTrades(p.poolAddress); } catch { trades = null; }

      // --- price at verdict: last BUY trade at/before the verdict, else
      // last minute-candle close, else hourly candle (open if the verdict
      // falls inside that hour, close otherwise). See lastTradeBefore for
      // why sells are excluded.
      let priceAtVerdict: number | null = null;
      let priceVerdictSource = "";
      let ohlcvMinuteSource: string | null = null;
      if (trades && trades.value.length > 0) {
        priceAtVerdict = lastTradeBefore(trades.value, p.decidedAt);
        if (priceAtVerdict !== null) priceVerdictSource = `${trades.provenance.source} (buy trades)`;
      }
      if (priceAtVerdict === null) {
        try {
          const minute = await coingecko.poolOhlcv(p.poolAddress, "minute", 1000);
          priceAtVerdict = lastCandleCloseBefore(minute.value, p.decidedAt);
          if (priceAtVerdict !== null) {
            priceVerdictSource = `${minute.provenance.source} (minute)`;
            ohlcvMinuteSource = minute.provenance.source;
          }
        } catch { /* minute OHLCV unavailable — fall through to hourly */ }
      }
      if (priceAtVerdict === null && ohlcv && ohlcv.value.length > 0) {
        priceAtVerdict = priceFromHourCandles(ohlcv.value, p.decidedAt);
        if (priceAtVerdict !== null) priceVerdictSource = `${ohlcv.provenance.source} (hour)`;
      }
      const priceAtCheck = info.value.base_token_price_usd === null ? null : Number(info.value.base_token_price_usd);
      const vol24 = Number(info.value.volume_usd?.h24 ?? 0);

      // --- reserve at verdict: derived from the G4 row only when the drain
      // timing makes it exact (drain before verdict -> pool already empty,
      // peak-minus-removed; drain after verdict -> pool intact, = peak).
      // Otherwise null + a note — never invented.
      let reserveAtVerdict: number | null = null;
      let reserveVerdictNote = "";
      const removed = liq?.removedUsd24h ?? 0;
      const peak = liq?.peakReserveUsd ?? null;
      if (liq && peak !== null && largestRemoveAt) {
        if (Date.parse(largestRemoveAt) <= Date.parse(p.decidedAt)) {
          reserveAtVerdict = Math.max(peak - removed, 0);
          reserveVerdictNote = `derived: peak $${peak.toFixed(2)} minus removed $${removed.toFixed(2)} (drain ${largestRemoveAt} precedes verdict; no adds recorded)`;
        } else {
          reserveAtVerdict = peak;
          reserveVerdictNote = `derived: peak $${peak.toFixed(2)} (pool intact at verdict; only remove was ${largestRemoveAt}, after the verdict)`;
        }
      } else if (liq && peak !== null && removed === 0) {
        reserveVerdictNote = "no snapshot at verdict time (0 liquidity events; discovery reserve is older, not used)";
      } else {
        reserveVerdictNote = "no G4 liquidity row and no snapshot at verdict time";
      }
      const reserveAtCheck = assessedInfo.value.reserve_in_usd === null ? null : Number(assessedInfo.value.reserve_in_usd);

      // --- classifier inputs
      const drainShare = peak !== null && peak > 0 && removed > 0 ? removed / peak : null;
      const priceChg = pct(priceAtCheck, priceAtVerdict);
      const reserveChg = pct(reserveAtCheck, reserveAtVerdict);
      const migrated = others.length > 0;
      const liveReserve = info.value.reserve_in_usd === null ? null : Number(info.value.reserve_in_usd);
      const aliveTrading = (liveReserve ?? 0) >= MIGRATED_MIN_RESERVE_USD && vol24 > 0 && priceAtCheck !== null;
      const hasData = priceAtVerdict !== null || priceAtCheck !== null || reserveAtCheck !== null || liq !== null || pools.value.length > 0;

      // Rug-signal time: the drain event when it exists; else the first
      // hourly candle at/below -80% of the verdict price.
      let rugSignalAt: string | null = null;
      if (drainShare !== null && drainShare >= 0.7 && largestRemoveAt) rugSignalAt = largestRemoveAt;
      else if (priceChg !== null && priceChg <= PRICE_RUG_PCT && priceAtVerdict !== null && ohlcv) {
        rugSignalAt = firstCandleAtOrBelow(ohlcv.value, p.decidedAt, priceAtVerdict * (1 + PRICE_RUG_PCT));
      }

      const classified = classifyOutcome({
        decidedAt: p.decidedAt,
        now,
        priceChgPct: priceChg,
        reserveChgPct: reserveChg,
        drainShareOfPeak: drainShare,
        rugSignalAt,
        migrated,
        aliveTrading,
        hasData,
      });

      const evidence: Record<string, unknown> = {
        name,
        verdictScore: p.score,
        assessedPool: p.poolAddress,
        assessedPoolDex: assessedPool?.dexId ?? null,
        livePool: livePool.address,
        livePoolDex: livePool.dexId,
        livePoolReserveUsd: liveReserve,
        otherLivePools: others.map((o) => ({ address: o.address, dex: o.dexId, reserveUsd: o.reserveUsd })),
        priceVerdictSource: priceVerdictSource || null,
        priceCheckSource: info.provenance.source,
        ohlcvSource: ohlcv?.provenance.source ?? null,
        ohlcvMinuteSource,
        tradesSource: trades?.provenance.source ?? null,
        tokenPoolsSource: pools.provenance.source,
        poolInfoSource: assessedInfo.provenance.source,
        g4Level: liq?.level ?? null,
        g4LargestRemoveUsd: liq?.largestRemoveUsd ?? null,
        g4LargestRemoveAt: largestRemoveAt,
        g4LargestRemover: liq?.largestRemover ?? null,
        g4LargestRemoveTx: largestRemoveEvent?.txHash ?? null,
        g4RemovedUsd24h: liq?.removedUsd24h ?? null,
        g4PeakReserveUsd: liq?.peakReserveUsd ?? null,
        g4FetchedAt: liq?.fetchedAt ?? null,
        vol24Usd: vol24,
      };
      const notesParts: string[] = [classified.reason];
      if (priceAtVerdict !== null && priceAtCheck !== null && priceChg !== null) {
        notesParts.push(`price ${fmtUsd(priceAtVerdict)} -> ${fmtUsd(priceAtCheck)} (${(priceChg * 100).toFixed(1)}%)`);
      } else if (priceAtVerdict === null) {
        notesParts.push("price at verdict unknown (no buy trade / minute / hour candle at or before verdict)");
      }
      if (reserveAtVerdict !== null && reserveAtCheck !== null && reserveChg !== null) {
        notesParts.push(`reserve ${fmtUsd(reserveAtVerdict)} -> ${fmtUsd(reserveAtCheck)} (${(reserveChg * 100).toFixed(1)}%)`);
      } else {
        notesParts.push(`reserve at verdict: ${reserveVerdictNote}; reserve at check ${fmtUsd(reserveAtCheck)}`);
      }
      if (migrated) notesParts.push(`migrated: live pool ${livePool.address} (${livePool.dexId}) reserve ${fmtUsd(liveReserve)}`);
      if (classified.outcome === "RUG" && rugSignalAt) {
        notesParts.push(`first rug signal ${rugSignalAt} (lead ${leadTimeMinutes(p.decidedAt, rugSignalAt)} min)`);
      }
      if (classified.outcome === "RUN" && !classified.final) {
        notesParts.push(`+24h due ${dueAt} — early call, re-confirmed then`);
      }
      const superseded = db.firstDecisionAfter(p.mint, p.decidedAt);
      if (superseded) {
        const gapMin = Math.round(((Date.parse(superseded.decidedAt) - Date.parse(p.decidedAt)) / 60000) * 10) / 10;
        notesParts.push(`PASS superseded ${gapMin} min later by ${superseded.verdict} (score ${superseded.score ?? "n/a"}) at ${superseded.decidedAt}`);
      }

      const row: db.OutcomeRow = {
        mint: p.mint,
        decisionId: p.decisionId,
        cycleId: p.cycleId,
        decidedAt: p.decidedAt,
        dueAt,
        outcome: classified.outcome,
        final: classified.final,
        checkedAt: now,
        priceAtVerdict,
        priceAtCheck,
        reserveAtVerdict,
        reserveAtCheck,
        leadTimeMinutes: classified.outcome === "RUG" ? leadTimeMinutes(p.decidedAt, rugSignalAt) : null,
        evidence,
        notes: notesParts.join("; "),
      };
      const saved = db.saveOutcome(row);
      if (saved === "inserted") counts.inserted += 1;
      if (saved === "updated") counts.updated += 1;
      if (saved === "kept") counts.kept += 1;
      rows.push(row);
      if (row.outcome === "RUN") counts.run += 1;
      if (row.outcome === "RUG") counts.rug += 1;
      if (row.outcome === "PENDING") counts.pending += 1;
      if (row.outcome === "UNKNOWN") counts.unknown += 1;
    } catch (err) {
      errors.push(`${p.mint}: ${(err as Error).message}`);
    }
  }
  db.logCalls("outcome", coingecko.callLog.slice(callsBefore));
  const verdictsAfter = db.verdictCounts();
  const verdictFlips: string[] = [];
  for (const p of everPass) {
    const after = db.getToken(p.mint)?.verdict ?? null;
    if (after !== mintVerdictBefore.get(p.mint)) {
      verdictFlips.push(`${p.mint.slice(0, 12)}…: ${mintVerdictBefore.get(p.mint)} -> ${after}`);
    }
  }
  return {
    reviewed: everPass.length,
    ...counts,
    errors,
    verdictsBefore,
    verdictsAfter,
    verdictFlips,
    creditsUsed: coingecko.callLog.slice(callsBefore).reduce((s, c) => s + c.credits, 0),
    rows,
  };
}
