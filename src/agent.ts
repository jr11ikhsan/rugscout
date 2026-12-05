// RugScout agent — the autonomous funnel (research 03 §6.1), one cycle:
//   [1] Discovery (Megafilter when Analyst / new_pools when Demo-keyless)
//   [2] Dedup: one pool per token (deepest reserve), skip already-FAIL tokens
//   [3] Detail batch: tokens/multi (1 credit) + token/info per candidate
//   [4] RPC verification: authorities + supply + top-10 (excl. pool accounts)
//   [5] Verdict + reasons -> watchlist + decision log (permanent per mint)
//   [6] Price refresh for the watchlist is a separate, cheaper step.
// The agent never moves funds. It only researches, monitors and reports.
import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { coingecko, type LiquidityEvent, type PoolItem } from "./coingecko.js";
import { verifyMint } from "./solana.js";
import {
  assess,
  cgTop10ShareBps,
  liquiditySignal,
  liquidityUnavailable,
  momentumFromPoolAttrs,
  pickSmartWallets,
  smartStance,
  smartTraderRow,
  smartVerdict,
  smartWalletProfile,
  LIQUIDITY_MIGRATION_MIN_RESERVE_USD,
  SMART_MONEY_BOT_TRADES,
  type Assessment,
  type LiquidityInput,
  type MomentumInput,
  type SmartMoneyInput,
  type SmartWallet,
  type TopHoldersInput,
} from "./score.js";
import * as db from "./db.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export interface CycleResult {
  cycleId: string;
  mode: string;
  discovered: number;
  candidates: number;
  passed: number;
  failed: number;
  conflicts: number;
  needsReview: number;
  skippedAlreadyAssessed: number;
  creditsUsed: number;
  assessments: Assessment[];
  errors: string[];
}

const num = (s: string | null | undefined): number | null => {
  if (s === null || s === undefined || s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

export async function runCycle(): Promise<CycleResult> {
  const cycleId = randomUUID().slice(0, 8);
  const callsBefore = coingecko.callLog.length;
  db.startCycle(cycleId, coingecko.mode);
  const errors: string[] = [];
  const assessments: Assessment[] = [];
  let discovered = 0;
  let skipped = 0;

  // [1] Discovery
  let pools: PoolItem[] = [];
  // fetchedAt of the discovery response, carried into the G3 momentum
  // provenance (the momentum is read from THIS pool row, not re-fetched).
  let discoveryFetchedAt = new Date().toISOString();
  try {
    if (coingecko.hasMegafilter) {
      // Param names are the DOCUMENTED ones (CoinGecko guide + MCP schema):
      // pool_created_hour_max (hours), reserve_in_usd_min, h24_volume_usd_min.
      // The M1 code used pool_age_max / reserve_usd_min / volume_24h_usd_min,
      // which are not documented params — the live probe will confirm the fix.
      const mfParams: Record<string, string | number> = {
        sort: "pool_created_at_desc",
        pool_created_hour_max: 24,
        reserve_in_usd_min: config.minReserveUsd,
        h24_volume_usd_min: 100,
      };
      if (config.megafilterChecks) mfParams.checks = config.megafilterChecks;
      const r = await coingecko.megafilter(mfParams);
      pools = r.value;
      discoveryFetchedAt = r.provenance.fetchedAt;
      if (pools.length < 5 && config.megafilterChecks) {
        // Quality pre-screen returned almost nothing — fall back to an
        // unfiltered Megafilter call for this cycle so the scout keeps
        // working instead of assessing zero candidates. Logged loudly.
        console.warn(`[agent] megafilter with checks="${config.megafilterChecks}" returned only ${pools.length} pools — retrying without checks this cycle.`);
        const r2 = await coingecko.megafilter({
          sort: "pool_created_at_desc",
          pool_created_hour_max: 24,
          reserve_in_usd_min: config.minReserveUsd,
          h24_volume_usd_min: 100,
        });
        pools = r2.value;
        discoveryFetchedAt = r2.provenance.fetchedAt;
      }
    } else {
      for (let pg = 1; pg <= config.newPoolsPages; pg++) {
        const r = await coingecko.newPools(pg);
        pools.push(...r.value);
        discoveryFetchedAt = r.provenance.fetchedAt;
        if (r.value.length === 0) break;
      }
    }
  } catch (err) {
    const msg = `discovery failed: ${(err as Error).message}`;
    errors.push(msg);
    db.finishCycle(cycleId, { discovered: 0, candidates: 0, passed: 0, failed: 0, conflicts: 0, needsReview: 0, skipped: 0, credits: coingecko.creditsUsed });
    throw new Error(msg);
  }
  discovered = pools.length;

  // [2] Dedup: one pool per base token — deepest reserve wins.
  // Only pools quoted in SOL or USDC are candidates (a pool vs an unknown quote
  // token tells us nothing about the base token's price).
  const byMint = new Map<string, PoolItem>();
  for (const p of pools) {
    if (!p.baseMint) continue;
    if (p.quoteMint !== SOL_MINT && p.quoteMint !== USDC_MINT) continue;
    const reserve = num(p.attributes.reserve_in_usd) ?? 0;
    if (reserve < config.minReserveUsd) continue;
    const prev = byMint.get(p.baseMint);
    if (!prev || reserve > (num(prev.attributes.reserve_in_usd) ?? 0)) byMint.set(p.baseMint, p);
  }
  const candidates = [...byMint.values()].slice(0, config.maxCandidatesPerCycle);
  for (const p of candidates) {
    db.recordPool({
      poolAddress: p.attributes.address,
      mint: p.baseMint!,
      quoteMint: p.quoteMint,
      dex: p.dexId,
      name: p.attributes.name,
      reserveUsd: num(p.attributes.reserve_in_usd),
      fdvUsd: num(p.attributes.fdv_usd),
      poolCreatedAt: p.attributes.pool_created_at,
    });
  }

  // Skip tokens already failed permanently (honeypot / live mint authority).
  const fresh: PoolItem[] = [];
  for (const p of candidates) {
    const existing = db.getToken(p.baseMint!);
    if (existing && existing.verdict === "FAIL") skipped += 1;
    else fresh.push(p);
  }

  // [3] Detail batch — tokens/multi in chunks of 30 (1 credit per chunk).
  const mints = fresh.map((p) => p.baseMint!);
  const meta = new Map<string, { name: string | null; symbol: string | null; priceUsd: string | null }>();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    try {
      const r = await coingecko.tokensMulti(chunk);
      for (const t of r.value) meta.set(t.address, { name: t.name, symbol: t.symbol, priceUsd: t.price_usd });
    } catch (err) {
      errors.push(`tokens/multi failed for ${chunk.length} mints: ${(err as Error).message}`);
    }
  }

  // [3b+4+5] Per candidate: token/info -> RPC verify -> assess -> persist.
  for (const p of fresh) {
    const mint = p.baseMint!;
    try {
      const info = await coingecko.tokenInfo(mint);
      if (info.value.is_nsfw) {
        // NSFW tokens are filtered out of the watchlist entirely.
        const a: Assessment = {
          mint,
          verdict: "FAIL",
          score: null,
          reasons: ["FAIL — token flagged NSFW by CoinGecko; excluded from the watchlist."],
          signals: {
            gtScore: info.value.gt_score, honeypot: info.value.is_honeypot,
            mintAuthorityCg: info.value.mint_authority, freezeAuthorityCg: info.value.freeze_authority,
            mintAuthorityRpc: undefined, freezeAuthorityRpc: undefined, rpcParsed: false,
            top10ShareBpsRpc: null, top10Cg: null, top10CgHoldersBps: null, topHoldersSource: null, gtVerified: info.value.gt_verified,
            graduated: null, developerHoldingPct: null, momentum: null, smartMoney: null, liquidity: null,
          },
          assessedAt: new Date().toISOString(),
        };
        assessments.push(a);
        db.saveAssessment(a, { name: meta.get(mint)?.name ?? info.value.name, symbol: meta.get(mint)?.symbol ?? info.value.symbol, poolAddress: p.attributes.address });
        db.logDecision(cycleId, a, p.attributes.address);
        continue;
      }
      const rpc = await verifyMint(mint, [p.attributes.address]);
      // G3 — momentum from the pool row the discovery call ALREADY
      // returned (0 extra API calls). Saved even for FAIL tokens: it is a
      // signal for the card, and the card shows it with its frame source.
      const momentum = momentumFromPoolAttrs(
        p.attributes,
        coingecko.hasMegafilter ? "GET /onchain/pools/megafilter (pool row)" : "GET /onchain/networks/solana/new_pools (pool row)",
        discoveryFetchedAt,
      );
      if (momentum) db.saveMomentum(mint, momentum);
      let a = assess(mint, info.value, rpc, null, { momentum });
      // Top Holders input for this candidate, kept so the G1 re-assessment
      // below re-applies the same concentration re-check (not a fresh fetch).
      let thInput: TopHoldersInput | null = null;
      // Top Holders (Analyst-only) is fetched ONLY for candidates that would
      // otherwise PASS — and only when the flag is on. Rationale: holder data
      // can only DOWNGRADE a verdict (PASS -> FAIL on concentration, or
      // PASS -> CONFLICT when it disagrees materially with RPC); it can never
      // rescue a FAIL / CONFLICT / NEEDS_REVIEW, so calling it for the ~12
      // already-failed tokens per cycle would burn credits and cycle time
      // for zero decision value. When the flag is off, the Demo path
      // (RPC + token/info distribution) runs unchanged.
      if (a.verdict === "PASS" && coingecko.hasTopHolders) {
        try {
          const th = await coingecko.topHolders(mint);
          const top10Bps = cgTop10ShareBps(th.value, [p.attributes.address]);
          db.saveTopHolders(mint, th.value, top10Bps, th.provenance.source, th.provenance.fetchedAt);
          const input: TopHoldersInput = {
            holders: th.value,
            top10ShareBps: top10Bps,
            source: th.provenance.source,
            fetchedAt: th.provenance.fetchedAt,
          };
          thInput = input;
          const rechecked = assess(mint, info.value, rpc, input, { momentum });
          if (rechecked.verdict !== "PASS") {
            rechecked.reasons.unshift(
              `Top Holders check changed the verdict: preliminary PASS re-assessed with CoinGecko top_holders (${th.value.length} holders, top-10 ${top10Bps === null ? "uncomputable" : `${(top10Bps / 100).toFixed(1)}%`}).`,
            );
          }
          a = rechecked;
        } catch (err) {
          // Top Holders failing must not kill the assessment: keep the PASS
          // and say so in the reasons, so the gap is visible, not hidden.
          a.reasons.push(
            `Note — CoinGecko Top Holders unavailable (${(err as Error).message}); concentration from Solana RPC / CoinGecko distribution only.`,
          );
        }
      }
      // G1 — smart money (PASS-only, downgrade-only, pro mode only). Runs
      // only on candidates that already PASS after the Top Holders re-check,
      // so it can never turn a FAIL into a PASS. "buying"/"holding"/"none"
      // add 0; "mixed" -5; "out" -10. On any API failure the PASS stands
      // and the gap is recorded in the reasons — same rule as Top Holders.
      let smInput: SmartMoneyInput | null = null;
      if (a.verdict === "PASS" && coingecko.mode === "pro") {
        const sm = await enrichSmartMoney(mint, info.value.symbol ?? null);
        if (sm) {
          db.saveSmartMoney(mint, sm);
          smInput = sm;
          a = assess(mint, info.value, rpc, thInput, { momentum, smartMoney: sm });
        }
      }
      // G4 — liquidity events (PASS-only, pro mode only). Runs only on
      // candidates that already PASS after the Top Holders re-check + G1,
      // so it can only flip a PASS to FAIL on a measured drain (danger),
      // never turn a FAIL into a PASS. On any API failure the PASS stands
      // and the gap is recorded in the reasons — same rule as Top Holders/G1.
      if (a.verdict === "PASS" && coingecko.mode === "pro") {
        const liq = await enrichLiquidity(mint, p.attributes.address);
        if (liq) {
          db.saveLiquidity(p.attributes.address, mint, liq.input, liq.events);
          a = assess(mint, info.value, rpc, thInput, { momentum, smartMoney: smInput, liquidity: liq.input });
        } else {
          a.reasons.push("Note — liquidity events unavailable (call failed); verdict unchanged.");
        }
      }
      assessments.push(a);
      db.saveAssessment(a, { name: meta.get(mint)?.name ?? info.value.name, symbol: meta.get(mint)?.symbol ?? info.value.symbol, poolAddress: p.attributes.address });
      db.logDecision(cycleId, a, p.attributes.address);
    } catch (err) {
      errors.push(`${mint}: ${(err as Error).message}`);
    }
  }

  const passed = assessments.filter((a) => a.verdict === "PASS").length;
  const failed = assessments.filter((a) => a.verdict === "FAIL").length;
  const conflicts = assessments.filter((a) => a.verdict === "CONFLICT").length;
  const needsReview = assessments.filter((a) => a.verdict === "NEEDS_REVIEW").length;
  const creditsUsed = coingecko.callLog.slice(callsBefore).reduce((s, c) => s + c.credits, 0);
  db.logCalls(cycleId, coingecko.callLog.slice(callsBefore));
  db.finishCycle(cycleId, { discovered, candidates: fresh.length, passed, failed, conflicts, needsReview, skipped, credits: creditsUsed });

  return {
    cycleId, mode: coingecko.mode, discovered, candidates: fresh.length,
    passed, failed, conflicts, needsReview, skippedAlreadyAssessed: skipped,
    creditsUsed, assessments, errors,
  };
}

/**
 * Re-review sweep: re-assess every token currently stuck at NEEDS_REVIEW
 * with the CURRENT pipeline (paced sequential RPC + token/info). The
 * NEEDS_REVIEW pile (30 tokens on 4 Dec) is stale M0 fallout — the M0 RPC
 * storm (parallel calls, 429s) and unparsed mints; M1 cycles already run
 * 0 NEEDS_REVIEW. But the agent only re-encounters a token when it reappears
 * in the newest-pools feed, which old tokens never do — so without this sweep
 * the stale pile never converts. One-shot command: `npm run re-review`.
 * FAIL verdicts stay permanent and are never touched; a token that still
 * cannot be parsed stays NEEDS_REVIEW with its reason updated.
 */
/** G1 — smart-money enrichment for ONE token that already PASSED.
 *  Returns the SmartMoneyInput, or null when the measurement failed (the
 *  caller keeps the PASS and records the gap in the reasons — same rule as
 *  Top Holders). Cost: 1 top_traders call + up to 3 wallet PnL calls.
 *  Never called for a non-PASS token: PASS-only scope, downgrade-only by
 *  design. Ported from the Builder Kit trading-screener recipe
 *  (`score.js`: traderRow / pickWallets / walletProfile / stance /
 *  smartVerdict) — same constants (bot cutoff 1,500 trades, 3 wallets,
 *  high-churn > 3,000 tokens, PnL sanity ceiling $500M). */
async function enrichSmartMoney(mint: string, symbol: string | null): Promise<SmartMoneyInput | null> {
  const fetchedAt = new Date().toISOString();
  try {
    const tt = await coingecko.topTraders(mint);
    const rows = tt.value.map(smartTraderRow);
    const likelyBots = rows.filter((r) => r.buys + r.sells > SMART_MONEY_BOT_TRADES).length;
    const neverBought = rows.filter((r) => r.buys === 0).length;
    const real = rows.filter((r) => r.buys > 0 && r.buys + r.sells <= SMART_MONEY_BOT_TRADES);
    const picks = pickSmartWallets(rows);
    const wallets: SmartWallet[] = [];
    for (const addr of picks) {
      try {
        const pnl = await coingecko.walletPnl(addr);
        const prof = smartWalletProfile(pnl.value);
        const stat = (pnl.value.token_stats ?? []).find((s) => s.address === mint);
        // "open" = the wallet PnL still lists an unrealized position in this
        // token; the trader-row balance is the second signal (either suffices).
        const open = stat !== undefined && stat.unrealized_pnl_usd !== null && stat.unrealized_pnl_usd !== undefined;
        const row = rows.find((r) => r.address === addr)!;
        wallets.push({
          address: addr,
          stance: smartStance({ ...row, open }),
          label: prof.label,
          winRate: prof.winRate,
          realizedUsd: prof.realizedUsd,
          tokensTraded: prof.tokensTraded,
        });
      } catch (err) {
        // One wallet's PnL failing must not lose the other two profiles.
        console.warn(`[agent] wallet PnL failed for ${addr.slice(0, 8)}… (${mint.slice(0, 8)}…): ${(err as Error).message}`);
        wallets.push({ address: addr, stance: null, label: "unavailable", winRate: null, realizedUsd: null, tokensTraded: 0 });
      }
    }
    const stillHolding = wallets.filter((w) => w.stance === "accumulating" || w.stance === "holding").length;
    const { verdict, text } = smartVerdict(wallets, symbol ?? mint.slice(0, 8));
    return {
      verdict,
      text,
      scanned: rows.length,
      likelyBots,
      neverBought,
      realTraders: real.length,
      stillHolding,
      wallets,
      source: `GET /networks/solana/tokens/{address}/top_traders + /onchain/wallets/{address}/pnl (${wallets.length} wallet${wallets.length === 1 ? "" : "s"})`,
      fetchedAt,
    };
  } catch (err) {
    console.warn(`[agent] smart money failed for ${mint}: ${(err as Error).message}`);
    return null;
  }
}

/** G4 — liquidity events for one pool (PASS-only, pro mode). Fetch order:
 *  1. liquidity_events (up to 3 pages) — a 400 means the DEX is not
 *     tracked (pump-fun etc.): return an `unavailable` input naming the
 *     DEX, saved like any other level (a gap, never "safe"). Any other
 *     transport error -> null (caller keeps the PASS and records the gap).
 *  2. poolInfo — the CURRENT reserve, the honest denominator. On failure
 *     the reserve stays null and the absolute fallbacks apply ($25k watch
 *     / $100k danger); the stored discovery-time reserve is NEVER used as
 *     the denominator — it goes stale within minutes (Lucy read 126%
 *     against it), and a stale denominator is worse than none.
 *  3. Migration guard — ONLY when the drain (without the guard) reaches
 *     danger: tokenPools for another live pool of the same mint (reserve
 *     >= $1,000). If one exists the signal is recomputed as `migrated`.
 *     If the guard call itself fails, the danger stands without it (and
 *     the warning is logged — a failed guard must not silently rescue a
 *     drain, nor silently condemn a migration). */
async function enrichLiquidity(
  mint: string,
  poolAddress: string,
): Promise<{ input: LiquidityInput; events: LiquidityEvent[] } | null> {
  try {
    const ev = await coingecko.liquidityEvents(poolAddress);
    let currentReserve: number | null = null;
    try {
      const pi = await coingecko.poolInfo(poolAddress);
      currentReserve = num(pi.value.reserve_in_usd);
    } catch (err) {
      console.warn(`[agent] poolInfo failed for ${poolAddress.slice(0, 8)}… (${mint.slice(0, 8)}…): ${(err as Error).message} — absolute fallbacks apply`);
    }
    const prelim = liquiditySignal(ev.value.events, currentReserve, {
      otherLivePool: null,
      truncated: ev.value.truncated,
      source: ev.provenance.source,
      fetchedAt: ev.provenance.fetchedAt,
    });
    let input = prelim;
    if (prelim.level === "danger") {
      try {
        const pools = await coingecko.tokenPools(mint);
        const other =
          pools.value
            .filter((p) => p.address !== poolAddress && (p.reserveUsd ?? 0) >= LIQUIDITY_MIGRATION_MIN_RESERVE_USD)
            .sort((a, b) => (b.reserveUsd ?? 0) - (a.reserveUsd ?? 0))[0] ?? null;
        if (other) {
          input = liquiditySignal(ev.value.events, currentReserve, {
            otherLivePool: { poolAddress: other.address, dexId: other.dexId, reserveUsd: other.reserveUsd },
            truncated: ev.value.truncated,
            source: ev.provenance.source,
            fetchedAt: ev.provenance.fetchedAt,
          });
        }
      } catch (err) {
        console.warn(`[agent] tokenPools (migration guard) failed for ${mint.slice(0, 8)}…: ${(err as Error).message} — danger stands without the guard`);
      }
    }
    return { input, events: ev.value.events };
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes("CoinGecko 400")) {
      const pool = db.getPool(poolAddress);
      const reason = `the ${pool?.dex ?? "unknown"} DEX is not tracked by the CoinGecko liquidity_events endpoint (Solana: PumpSwap + Meteora DAMM v2 only)`;
      const fetchedAt = new Date().toISOString();
      return { input: liquidityUnavailable(reason, "GET /networks/solana/pools/{address}/liquidity_events", fetchedAt), events: [] };
    }
    console.warn(`[agent] liquidity events failed for ${mint.slice(0, 8)}…: ${msg}`);
    return null;
  }
}

/** Full re-assessment of one already-PASS token, shared by the G1 backfill
 *  and the G4 liquidity monitor: token/info -> RPC -> stored momentum ->
 *  Top Holders -> smart money -> liquidity. PASS-only (the caller only
 *  passes PASS tokens; a re-assessment that no longer passes is recorded
 *  as a flip, never silently kept).
 *
 *  `freshEnrichment: true` (backfill): re-fetch Top Holders + smart money
 *  fresh, exactly as the original backfill did. `false` (monitor): re-apply
 *  the STORED Top Holders + smart money rows, so the monitor measures
 *  liquidity — not concentration or trader stance — and burns no extra
 *  calls on signals it is not watching. Fresh in both paths: token/info,
 *  RPC, stored momentum, liquidity.
 *
 *  `liqOverride`: a pre-measured liquidity result (the monitor already
 *  fetched it to decide whether the level changed) — re-used instead of
 *  fetching twice. Returns the new assessment plus whether the smart-money
 *  and liquidity steps ran. */
async function reassessPassToken(
  t: { mint: string; name: string | null; symbol: string | null; pool_address: string | null },
  opts: { freshEnrichment: boolean },
  liqOverride?: { input: LiquidityInput; events: LiquidityEvent[] },
): Promise<{ a: Assessment; smartMoneyRan: boolean; liquidityRan: boolean }> {
  const info = await coingecko.tokenInfo(t.mint);
  const rpc = await verifyMint(t.mint, t.pool_address ? [t.pool_address] : []);
  const storedMomentum = db.getMomentum(t.mint);
  let thInput: TopHoldersInput | null = null;
  let a = assess(t.mint, info.value, rpc, null, { momentum: storedMomentum });
  if (a.verdict === "PASS" && coingecko.hasTopHolders) {
    if (opts.freshEnrichment) {
      try {
        const th = await coingecko.topHolders(t.mint);
        const top10Bps = cgTop10ShareBps(th.value, t.pool_address ? [t.pool_address] : []);
        db.saveTopHolders(t.mint, th.value, top10Bps, th.provenance.source, th.provenance.fetchedAt);
        thInput = { holders: th.value, top10ShareBps: top10Bps, source: th.provenance.source, fetchedAt: th.provenance.fetchedAt };
        a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum });
      } catch (err) {
        a.reasons.push(`Note — CoinGecko Top Holders unavailable (${(err as Error).message}); concentration from Solana RPC / CoinGecko distribution only.`);
      }
    } else {
      const storedTh = db.getTopHolders(t.mint);
      if (storedTh) {
        thInput = { holders: storedTh.holders, top10ShareBps: storedTh.top10ShareBps, source: storedTh.source, fetchedAt: storedTh.fetchedAt };
        a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum });
      }
    }
  }
  let smInput: SmartMoneyInput | null = null;
  let smartMoneyRan = false;
  if (a.verdict === "PASS" && coingecko.mode === "pro") {
    if (opts.freshEnrichment) {
      const sm = await enrichSmartMoney(t.mint, t.symbol);
      if (sm) {
        db.saveSmartMoney(t.mint, sm);
        smInput = sm;
        smartMoneyRan = true;
        a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum, smartMoney: sm });
      } else {
        a.reasons.push("Note — smart money unavailable (top_traders call failed); verdict unchanged.");
      }
    } else {
      const storedSm = db.getSmartMoney(t.mint);
      if (storedSm) {
        smInput = storedSm;
        a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum, smartMoney: storedSm });
      }
    }
  }
  let liquidityRan = false;
  if (a.verdict === "PASS" && coingecko.mode === "pro" && t.pool_address) {
    const liq = liqOverride ?? (await enrichLiquidity(t.mint, t.pool_address));
    if (liq) {
      db.saveLiquidity(t.pool_address, t.mint, liq.input, liq.events);
      a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum, smartMoney: smInput, liquidity: liq.input });
      liquidityRan = true;
    } else {
      a.reasons.push("Note — liquidity events unavailable (call failed); verdict unchanged.");
    }
  }
  return { a, smartMoneyRan, liquidityRan };
}

/** G1 backfill — enrich the tokens that ALREADY PASS with smart money, so
 *  the two live PASS tokens (Lucy, Seter) get a smart-money verdict without
 *  waiting for them to re-appear in the discovery feed. Full re-assessment
 *  via reassessPassToken (fresh Top Holders + smart money + liquidity);
 *  PASS-only (FAIL/CONFLICT/NEEDS_REVIEW are never touched). The
 *  re-assessment can move a score by the smart-money downgrade (mixed −5,
 *  out −10), by the G4 liquidity level (watch/migrated −5, danger flips
 *  PASS -> FAIL), or by fresh live data — never by the smart-money step
 *  raising it. */
export async function enrichPassTokens(): Promise<{ reviewed: number; enriched: number; flipped: number; errors: string[] }> {
  const pass = db.listTokensByVerdict("PASS");
  const errors: string[] = [];
  let enriched = 0;
  let flipped = 0;
  for (const t of pass) {
    try {
      const { a, smartMoneyRan } = await reassessPassToken(t, { freshEnrichment: true });
      if (smartMoneyRan) enriched += 1;
      if (a.verdict !== "PASS") flipped += 1;
      db.saveAssessment(a, { name: t.name, symbol: t.symbol, poolAddress: t.pool_address });
      db.logDecision("smart-money-backfill", a, t.pool_address);
    } catch (err) {
      errors.push(`${t.mint}: ${(err as Error).message}`);
    }
  }
  return { reviewed: pass.length, enriched, flipped, errors };
}

/** G4 monitor — re-measure liquidity for every token that currently
 *  PASSes, and re-assess when the level changed (or on first run with no
 *  stored row). The measurement itself is cheap (liquidity_events +
 *  poolInfo, + tokenPools only on a danger reading); the full
 *  re-assessment runs only when the change touches a score-affecting
 *  level (watch/danger/migrated on either side of the change) — a
 *  clean <-> unavailable flip only updates the stored row and the card,
 *  it does not rewrite the verdict. A danger reading flips PASS -> FAIL
 *  (measured, decision logged as "liquidity-watch"). */
export async function refreshLiquidityForPassTokens(): Promise<{
  reviewed: number;
  enriched: number;
  watch: number;
  danger: number;
  migrated: number;
  unavailable: number;
  flipped: number;
  errors: string[];
}> {
  const pass = db.listTokensByVerdict("PASS");
  const errors: string[] = [];
  let enriched = 0;
  let flipped = 0;
  const counts = { watch: 0, danger: 0, migrated: 0, unavailable: 0 };
  const scoreAffecting = (l: string): boolean => l === "watch" || l === "danger" || l === "migrated";
  // Quota audit: the README promises every CoinGecko call is logged. The
  // backfill/monitor paths never logged theirs (the G1 backfill has the
  // same gap — out of G4 scope); snapshot the in-memory call log here so
  // the monitor's calls land in calls_log under "liquidity-watch".
  const callsBefore = coingecko.callLog.length;
  for (const t of pass) {
    try {
      if (!t.pool_address) {
        errors.push(`${t.mint}: no pool address stored`);
        continue;
      }
      const prev = db.getLiquidity(t.mint);
      const liq = await enrichLiquidity(t.mint, t.pool_address);
      if (!liq) {
        errors.push(`${t.mint}: liquidity events call failed`);
        continue;
      }
      db.saveLiquidity(t.pool_address, t.mint, liq.input, liq.events);
      const level = liq.input.level;
      if (level === "watch") counts.watch += 1;
      if (level === "danger") counts.danger += 1;
      if (level === "migrated") counts.migrated += 1;
      if (level === "unavailable") counts.unavailable += 1;
      const changed = prev === null || prev.level !== level;
      if (changed && (prev === null || scoreAffecting(level) || scoreAffecting(prev.level))) {
        const { a } = await reassessPassToken(t, { freshEnrichment: false }, liq);
        if (a.verdict !== "PASS") flipped += 1;
        db.saveAssessment(a, { name: t.name, symbol: t.symbol, poolAddress: t.pool_address });
        db.logDecision("liquidity-watch", a, t.pool_address);
        enriched += 1;
      }
    } catch (err) {
      errors.push(`${t.mint}: ${(err as Error).message}`);
    }
  }
  db.logCalls("liquidity-watch", coingecko.callLog.slice(callsBefore));
  return { reviewed: pass.length, enriched, ...counts, flipped, errors };
}

export async function reReviewStale(): Promise<{ reviewed: number; converted: Assessment[]; errors: string[] }> {
  const stale = db.listTokensByVerdict("NEEDS_REVIEW");
  const converted: Assessment[] = [];
  const errors: string[] = [];
  for (const t of stale) {
    try {
      const info = await coingecko.tokenInfo(t.mint);
      if (info.value.is_nsfw) {
        const a: Assessment = {
          mint: t.mint, verdict: "FAIL", score: null,
          reasons: ["FAIL — token flagged NSFW by CoinGecko; excluded from the watchlist."],
          signals: {
            gtScore: info.value.gt_score, honeypot: info.value.is_honeypot,
            mintAuthorityCg: info.value.mint_authority, freezeAuthorityCg: info.value.freeze_authority,
            mintAuthorityRpc: undefined, freezeAuthorityRpc: undefined, rpcParsed: false,
            top10ShareBpsRpc: null, top10Cg: null, top10CgHoldersBps: null, topHoldersSource: null, gtVerified: info.value.gt_verified,
            graduated: null, developerHoldingPct: null, momentum: null, smartMoney: null, liquidity: null,
          },
          assessedAt: new Date().toISOString(),
        };
        converted.push(a);
        db.saveAssessment(a, { name: t.name, symbol: t.symbol, poolAddress: t.pool_address });
        db.logDecision("re-review", a, t.pool_address);
        continue;
      }
      const rpc = await verifyMint(t.mint, t.pool_address ? [t.pool_address] : []);
      // Momentum is NOT re-measured in a re-review (no pool row in hand —
      // the discovery pool is hours old). The stored momentum row from the
      // original cycle is re-applied so the score does not silently move
      // by up to 5 points just because the re-review could not re-measure it.
      const storedMomentum = db.getMomentum(t.mint);
      let a = assess(t.mint, info.value, rpc, null, { momentum: storedMomentum });
      let thInput: TopHoldersInput | null = null;
      if (a.verdict === "PASS" && coingecko.hasTopHolders) {
        try {
          const th = await coingecko.topHolders(t.mint);
          const top10Bps = cgTop10ShareBps(th.value, t.pool_address ? [t.pool_address] : []);
          db.saveTopHolders(t.mint, th.value, top10Bps, th.provenance.source, th.provenance.fetchedAt);
          thInput = { holders: th.value, top10ShareBps: top10Bps, source: th.provenance.source, fetchedAt: th.provenance.fetchedAt };
          a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum });
        } catch (err) {
          a.reasons.push(`Note — CoinGecko Top Holders unavailable (${(err as Error).message}); concentration from Solana RPC / CoinGecko distribution only.`);
        }
      }
      // G1 — smart money (PASS-only, downgrade-only, pro mode only).
      if (a.verdict === "PASS" && coingecko.mode === "pro") {
        const sm = await enrichSmartMoney(t.mint, t.symbol);
        if (sm) {
          db.saveSmartMoney(t.mint, sm);
          a = assess(t.mint, info.value, rpc, thInput, { momentum: storedMomentum, smartMoney: sm });
        }
      }
      converted.push(a);
      db.saveAssessment(a, { name: t.name, symbol: t.symbol, poolAddress: t.pool_address });
      db.logDecision("re-review", a, t.pool_address);
    } catch (err) {
      errors.push(`${t.mint}: ${(err as Error).message}`);
    }
  }
  return { reviewed: stale.length, converted, errors };
}

/** [6] Refresh prices for every token on the watchlist — 1 credit per ≤100 tokens.
 *  CoinGecko token_price accepts at most 100 addresses per call (HTTP 400
 *  "maximum 100 addresses allowed" above that — seen live 4 Dec 2026 once
 *  the watchlist passed 100 tokens), so the watchlist is chunked here.
 *  The assessment path never calls this function. */
export async function refreshWatchlistPrices(): Promise<{ updated: number; fetchedAt: string; source: string }> {
  const watchlist = db.listWatchlist();
  const mints = watchlist.map((t) => t.mint);
  if (mints.length === 0) return { updated: 0, fetchedAt: new Date().toISOString(), source: "watchlist empty" };
  const merged: Record<string, string> = {};
  let fetchedAt = "";
  let source = "";
  const chunks = Math.ceil(mints.length / 100);
  for (let i = 0; i < mints.length; i += 100) {
    const r = await coingecko.tokenPriceBatch(mints.slice(i, i + 100));
    Object.assign(merged, r.value);
    fetchedAt = r.provenance.fetchedAt;
    source = r.provenance.source;
  }
  db.updatePrices(merged, source, fetchedAt);
  db.logCalls("refresh", coingecko.callLog.slice(-chunks));
  return { updated: Object.keys(merged).length, fetchedAt, source };
}
