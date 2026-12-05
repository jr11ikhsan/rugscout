// RugScout scoring — a verdict with reasons, never a bare number.
// Inputs: CoinGecko token/info (aggregator) + Solana RPC mint check (chain truth).
//
// Hard rules (from CARA-JUARA / research 03):
//  - Sources conflict (CG says authority revoked, RPC says live, or vice versa)
//    => verdict CONFLICT, NO final score. Both values are shown as-is.
//  - is_honeypot "unknown" is displayed as unknown, never rounded to safe.
//  - A token failed for honeypot / live mint authority is NEVER re-assessed:
//    the verdict is permanent per mint (stored with assessed_at).
//  - RPC data that could not be parsed (Token-2022) => verdict NEEDS_REVIEW, no score.
import type { TokenInfoAttrs, PoolAttrs, WalletPnlAttrs } from "./coingecko.js";
import type { RpcMintCheck } from "./solana.js";
import { config } from "./config.js";

export type Verdict = "PASS" | "FAIL" | "CONFLICT" | "NEEDS_REVIEW";

export interface Assessment {
  mint: string;
  verdict: Verdict;
  /** null when verdict is CONFLICT or NEEDS_REVIEW — no final score is given. */
  score: number | null;
  reasons: string[]; // human-readable, each tied to a measured value
  signals: {
    gtScore: number | null;
    honeypot: string | null;
    mintAuthorityCg: string | null;
    freezeAuthorityCg: string | null;
    mintAuthorityRpc: string | null | undefined;
    freezeAuthorityRpc: string | null | undefined;
    rpcParsed: boolean;
    top10ShareBpsRpc: number | null;
    top10Cg: string | null;
    /** Top-10 share (bps) from CoinGecko top_holders (Analyst), excl. pool accounts. null = not fetched / uncomputable. */
    top10CgHoldersBps: number | null;
    /** "endpoint @ fetched_at" of the top_holders call, or null when not fetched. */
    topHoldersSource: string | null;
    gtVerified: boolean | null;
    graduated: boolean | null;
    developerHoldingPct: string | null;
    /** Momentum (G3): buyer share + sub-score, or null when no trades were in the pool row. */
    momentum: MomentumInput | null;
    /** Smart money (G1): one-line verdict, or null when not measured (non-PASS / keyless). */
    smartMoney: SmartMoneyInput | null;
    /** Liquidity events (G4): drain level + measured amounts, or null when not measured (non-PASS / keyless). */
    liquidity: LiquidityInput | null;
  };
  assessedAt: string;
}

/* ------------------------------------------------------------------ G3: momentum
 * Momentum is computed ONLY from the pool row the discovery call already
 * returned (Megafilter / new_pools `transactions`, `volume_usd`,
 * `price_change_percentage` — 0 extra API calls). Formula ported from the
 * Builder Kit trading-screener recipe (`score.js` momentumScore), with the
 * recipe's own weights: pressure 40% + acceleration 30% + trend 30%.
 *
 *   buyShare  = mean over h1,h6 of buyers/(buyers+sellers)   [unique traders]
 *   pressure  = clamp(((buyShare - 0.35) / 0.3) * 100)        [0..100]
 *   accel     = h1 volume / (h24 volume / 24); accelScore = clamp(accel * 50)
 *   trend     = clamp(50 + h6 price_change_pct * 1.5)
 *   momentum  = round(0.4*pressure + 0.3*accelScore + 0.3*trend)   [0..100]
 *
 * HONEST LIMIT (minutes-old pools): a pool younger than 1h has IDENTICAL
 * numbers in every frame (m5..h24 are all "since creation"), so buyShare is
 * the pool's lifetime buyer share, accel is 1.0 by construction (h1 vol ==
 * h24 vol), and trend is the lifetime price move. The sub-score still reads
 * "who is buying vs selling since this pool opened" — but it is NOT a
 * 1h-vs-6h trend comparison until the pool is older than 1h. The card
 * shows the frame source so a reader can see this.
 *
 * Effect on the main score (bounded, never flips a verdict — verdicts are
 * decided by the hard gates in assess(), not by the score): momentum >= 60
 * adds +5, <= 40 subtracts 5, otherwise 0. A token with no trades in the
 * pool row gets momentum null and no adjustment. */

export interface MomentumInput {
  /** Unique buyers / sellers over the h24 frame (pool lifetime for young pools). */
  buyers: number | null;
  sellers: number | null;
  /** Raw trade counts over h24 (buys/sells, not unique traders). */
  buys: number | null;
  sells: number | null;
  /** Mean buyer share over h1+h6 (0..1), null when no traders in either frame. */
  buyShare: number | null;
  /** 0..100 sub-score (recipe weights above). */
  momentumScore: number;
  /** Last-hour volume as a multiple of the 24h hourly average (1.0 = flat). */
  accel: number | null;
  /** Price change % over 6h (lifetime move for pools < 6h old). */
  priceChange6hPct: number | null;
  source: string;
  fetchedAt: string;
}

const clamp100 = (n: number): number => Math.max(0, Math.min(100, n));

export function momentumFromPoolAttrs(attrs: PoolAttrs, source: string, fetchedAt: string): MomentumInput | null {
  const tx = attrs.transactions ?? {};
  const vol = attrs.volume_usd ?? {};
  const pc = attrs.price_change_percentage ?? {};
  const n = (v: string | null | undefined): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
  };
  const ratio = (k: string): number | null => {
    const b = tx[k]?.buyers;
    const s = tx[k]?.sellers;
    if (b === undefined || s === undefined || b === null || s === null) return null;
    return b + s > 0 ? b / (b + s) : null;
  };
  const r1 = ratio("h1");
  const r6 = ratio("h6");
  const parts = [r1, r6].filter((x): x is number => x !== null);
  const h24 = tx.h24;
  const totalTrades = (h24?.buys ?? 0) + (h24?.sells ?? 0);
  // No traders in either frame and no trades at all: nothing to read.
  if (parts.length === 0 && totalTrades === 0) return null;
  const buyShare = parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : 0.5;
  const pressure = clamp100(((buyShare - 0.35) / 0.3) * 100);
  const hourlyAvg = (n(vol.h24) ?? 0) / 24;
  const accel = hourlyAvg > 0 ? (n(vol.h1) ?? 0) / hourlyAvg : 0;
  const accelScore = clamp100(accel * 50);
  const pc6 = n(pc.h6);
  const trend = clamp100(50 + (pc6 ?? 0) * 1.5);
  return {
    buyers: h24?.buyers ?? null,
    sellers: h24?.sellers ?? null,
    buys: h24?.buys ?? null,
    sells: h24?.sells ?? null,
    buyShare,
    momentumScore: Math.round(0.4 * pressure + 0.3 * accelScore + 0.3 * trend),
    accel,
    priceChange6hPct: pc6,
    source,
    fetchedAt,
  };
}

/* ------------------------------------------------------------------ G1: smart money
 * Smart money is measured ONLY for candidates that already PASS (scope
 * PASS-only): 1 top_traders call + up to 3 wallet PnL calls per PASS
 * token. Logic ported from the Builder Kit trading-screener recipe
 * (`score.js`: traderRow / pickWallets / walletProfile / stance /
 * smartVerdict), same constants: bot cutoff 1,500 trades in the token,
 * 3 wallets profiled, high-churn above 3,000 tokens lifetime, lifetime-PnL
 * sanity ceiling $500M.
 *
 *   trader row: balance, buys, sells, realized/unrealized PnL, bought/sold USD
 *   real trader: buys > 0 AND buys+sells <= 1500 (bots + never-bought dropped)
 *   stance: balance > 0 (or open via wallet PnL) -> buys > sells*1.5 ?
 *           "accumulating" : "holding"; else sells > 0 ? "exited" : "holding"
 *   wallet label: proven_trader (5+ sold, >=60% wins, realized > 0) /
 *           profitable (realized > 0) / unprofitable (<= 0) /
 *           high_churn (>3000 tokens) / unreliable (absurd lifetime PnL)
 *   verdict (over PROVEN + PROFITABLE profiled wallets only):
 *           none (no profitable wallet to follow) / out (all exited) /
 *           buying (none out, some accumulating) / holding (none out, none
 *           accumulating) / mixed (some in, some out)
 *
 * Effect on the main score — DOWNGRADE-ONLY, by design: "buying"/"holding"/
 * "none" add 0 (the one-line verdict is the reinforcement, not points);
 * "mixed" subtracts 5; "out" subtracts 10. Smart money can never raise a
 * score and, since it only ever runs on an already-PASS token, can never
 * turn a FAIL into a PASS. */

export interface SmartTraderRow {
  address: string;
  realizedUsd: number;
  unrealizedUsd: number | null;
  balance: number;
  buys: number;
  sells: number;
  boughtUsd: number;
  soldUsd: number;
}

export interface SmartWallet {
  address: string;
  stance: "accumulating" | "holding" | "exited" | null;
  label: "proven_trader" | "profitable" | "unprofitable" | "high_churn" | "unreliable" | "unavailable";
  winRate: number | null;
  realizedUsd: number | null;
  tokensTraded: number;
}

export interface SmartMoneyInput {
  /** "buying" | "holding" | "mixed" | "out" | "none" (recipe smartVerdict). */
  verdict: string;
  /** One-line plain-words verdict, e.g. "Smart money is net buying X: 2 of 3 profitable top traders are adding". */
  text: string;
  scanned: number;
  likelyBots: number;
  neverBought: number;
  realTraders: number;
  stillHolding: number;
  wallets: SmartWallet[];
  source: string;
  fetchedAt: string;
}

export const SMART_MONEY_BOT_TRADES = 1500;
export const SMART_MONEY_WALLETS_TO_PROFILE = 3;
export const SMART_MONEY_HIGH_CHURN_TOKENS = 3000;
const SMART_MONEY_PNL_CEILING_USD = 500_000_000;

const fnum = (v: unknown, dflt: number | null = null): number | null => {
  if (v === null || v === undefined || v === "") return dflt;
  const x = Number(v);
  return Number.isFinite(x) ? x : dflt;
};

export function smartTraderRow(t: {
  address: string;
  realized_pnl_usd?: string | null;
  unrealized_pnl_usd?: string | null;
  token_balance?: string | null;
  total_buy_count?: number;
  total_sell_count?: number;
  total_buy_usd?: string | null;
  total_sell_usd?: string | null;
}): SmartTraderRow {
  return {
    address: t.address,
    realizedUsd: fnum(t.realized_pnl_usd, 0) ?? 0,
    unrealizedUsd: fnum(t.unrealized_pnl_usd),
    balance: fnum(t.token_balance, 0) ?? 0,
    buys: t.total_buy_count ?? 0,
    sells: t.total_sell_count ?? 0,
    boughtUsd: fnum(t.total_buy_usd, 0) ?? 0,
    soldUsd: fnum(t.total_sell_usd, 0) ?? 0,
  };
}

export function smartStance(row: SmartTraderRow & { open?: boolean }): "accumulating" | "holding" | "exited" {
  if (row.balance > 0 || row.open) return row.buys > row.sells * 1.5 ? "accumulating" : "holding";
  return row.sells > 0 ? "exited" : "holding";
}

/** Wallets worth a PnL lookup: skip likely bots and wallets that never bought. */
export function pickSmartWallets(rows: SmartTraderRow[]): string[] {
  return rows
    .filter((r) => r.buys > 0 && r.buys + r.sells <= SMART_MONEY_BOT_TRADES)
    .slice(0, SMART_MONEY_WALLETS_TO_PROFILE)
    .map((r) => r.address);
}

export function smartWalletProfile(pnl: WalletPnlAttrs | null): {
  available: boolean;
  label: SmartWallet["label"];
  winRate: number | null;
  realizedUsd: number | null;
  tokensTraded: number;
} {
  if (!pnl) return { available: false, label: "unavailable", winRate: null, realizedUsd: null, tokensTraded: 0 };
  const stats = (pnl.token_stats ?? []).filter((s) => {
    const v = Math.abs(fnum(s.realized_pnl_usd, 0) ?? 0);
    const vol = (fnum(s.total_buy_usd, 0) ?? 0) + (fnum(s.total_sell_usd, 0) ?? 0);
    return !(v > Math.max(vol * 25, 2_000_000) && v > 250_000);
  });
  const total = fnum(pnl.total_realized_pnl_usd);
  const realized = total !== null && Math.abs(total) <= SMART_MONEY_PNL_CEILING_USD ? total : null;
  const sold = stats.filter((s) => (s.total_sell_count ?? 0) > 0).map((s) => fnum(s.realized_pnl_usd, 0) ?? 0);
  const wins = sold.filter((v) => v > 0).length;
  const winRate = sold.length ? wins / sold.length : null;
  const tokens = pnl.total_tokens ?? 0;
  let label: SmartWallet["label"];
  if (tokens > SMART_MONEY_HIGH_CHURN_TOKENS) label = "high_churn";
  else if (sold.length >= 5 && (winRate ?? 0) >= 0.6 && (realized ?? 0) > 0) label = "proven_trader";
  else if (realized === null) label = "unreliable";
  else if (realized > 0) label = "profitable";
  else label = "unprofitable";
  return { available: true, label, winRate: winRate === null ? null : Math.round(winRate * 1000) / 1000, realizedUsd: realized === null ? null : Math.round(realized), tokensTraded: tokens };
}

/** One-line smart-money verdict over the PROVEN + PROFITABLE profiled wallets. */
export function smartVerdict(wallets: SmartWallet[], symbol: string): { verdict: string; text: string } {
  const good = wallets.filter((w) => w.stance && (w.label === "proven_trader" || w.label === "profitable"));
  const inn = good.filter((w) => w.stance !== "exited").length;
  const adding = good.filter((w) => w.stance === "accumulating").length;
  const out = good.length - inn;
  if (!good.length) return { verdict: "none", text: `No profitable top traders to follow in ${symbol}` };
  if (inn === 0) return { verdict: "out", text: `Smart money has exited ${symbol}` };
  if (out === 0 && adding > 0) return { verdict: "buying", text: `Smart money is net buying ${symbol}: ${adding} of ${good.length} profitable top traders are adding` };
  if (out === 0) return { verdict: "holding", text: `Smart money is holding ${symbol}: ${inn} of ${good.length} profitable top traders still in, none adding` };
  return { verdict: "mixed", text: `Smart money is split on ${symbol}: ${inn} of ${good.length} profitable top traders still in, ${out} out` };
}

/* ------------------------------------------------------------------ G4: liquidity events
 * Liquidity events are measured ONLY for candidates that already PASS
 * (scope PASS-only, pro mode): 1 liquidity_events call + 1 poolInfo call
 * per PASS pool (+ 1 tokenPools call ONLY when a danger-level drain is
 * found, as the migration guard). Source: GET /onchain/networks/{network}/
 * pools/{pool_address}/liquidity_events (Analyst+), per_page=50, up to
 * 3 pages (150 events), newest first.
 *
 * WHAT THE ENDPOINT DOES AND DOES NOT SAY (measured live 5 Dec 2026):
 *  - It returns add/remove events with volume_in_usd (a STRING, always
 *    positive — direction is carried by `kind`, never by the sign) and
 *    tx_from_address (the sender — who pulled the liquidity).
 *  - Its history carries NO initial add for any of the 3 live PASS pools
 *    (Lucy, Seter, ACR each returned 0 add events), so a "net drain" is
 *    NEVER computed from add−remove. The signal is removes vs the pool's
 *    CURRENT reserve.
 *  - Coverage is PumpSwap + Meteora DAMM v2 ONLY (docs + verified live:
 *    a fresh pump-fun pool returns 400 "not tracked for this network or
 *    DEX"). A 400 means "unavailable", never "safe".
 *
 * THE DENOMINATOR (the one design decision that matters): the drain share
 * is removed-24h / (CURRENT reserve + removed-24h) — the share of the
 * pool's recent peak liquidity that was pulled. The discovery-time reserve
 * is NEVER the denominator: it goes stale within minutes (Lucy read 126%
 * against it — a $92,802 remove vs a $73,686 discovery-time reserve).
 * The current reserve comes from a fresh poolInfo call at measurement time.
 *
 * THE MIGRATION GUARD: a drain can be a pool MOVE, not a rug. When the
 * drain reaches the danger threshold, the caller checks tokenPools for
 * another live pool for the same mint (reserve >= $1,000). If one exists
 * the level is `migrated`, the verdict stands, and the new pool is named.
 * Measured live 5 Dec: Seter's DAMM v2 pool drained to $2.66 (99.9% of
 * peak) but a meteora-dbc pool for the same mint holds $89,800 — a
 * migration, not a rug. Without this guard Seter would wrongly flip FAIL.
 * Lucy had NO other pool (reserve $0.01) — a confirmed drain.
 *
 * Effect on the verdict — the ONLY G4 effect that flips a verdict, and
 * only on measured evidence: a `danger` reading (drain >= 50% of peak,
 * no other live pool) is a hard FAIL in assess(). `watch` (>= 10% of
 * peak) subtracts 5, `migrated` subtracts 5, `clean` adds 0, `unavailable`
 * adds 0 with a reason line naming the gap. When the current reserve is
 * unknown (poolInfo failed and no stored reserve), absolute fallbacks
 * apply: >= $25k removed -> watch, >= $100k -> danger.
 *
 * Thresholds are builder-chosen v1 (5 Dec 2026). The two live cases sit
 * far from the line (Lucy 100.0%, Seter 99.9% — danger; ACR 0% — clean),
 * so no borderline tuning was needed; recalibrate after readings accrue. */

export type LiquidityLevel = "clean" | "watch" | "danger" | "migrated" | "unavailable";

export interface LiquidityInput {
  level: LiquidityLevel;
  /** One-line plain-words reading, e.g. "Liquidity drained: $92,802 removed in 24h (100.0% of the pool's recent peak $92,802) in 1 remove, largest $92,802 (100.0%) by XmZ37DAikh… at 2026-12-04T12:04:37Z; current reserve $0.01 — pool effectively empty." */
  text: string;
  events24h: number;
  adds24h: number;
  removes24h: number;
  addedUsd24h: number;
  removedUsd24h: number;
  largestRemoveUsd: number | null;
  /** Largest single remove as a fraction (0..1) of the recent peak; null when the peak is unknown. */
  largestRemovePctOfPeak: number | null;
  /** tx_from_address of the largest remove, or null when there is none. */
  largestRemover: string | null;
  /** ISO timestamp of the latest remove, or null when there is none. */
  latestRemoveAt: string | null;
  /** Current reserve from a fresh poolInfo call; null when it could not be read. */
  currentReserveUsd: number | null;
  /** Current reserve + removed in 24h; null when neither is known. */
  peakReserveUsd: number | null;
  /** Another live pool for the same mint (migration guard), or null. */
  otherLivePool: { poolAddress: string; dexId: string | null; reserveUsd: number | null } | null;
  /** All events returned by the endpoint (any age), before the 24h filter. */
  totalEvents: number;
  /** True when the endpoint had more pages than the 3-page cap — 24h totals are a lower bound. */
  truncated: boolean;
  /** Why the level is `unavailable` (DEX not tracked, etc.), or null. */
  unavailableReason: string | null;
  source: string;
  fetchedAt: string;
}

export const LIQUIDITY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const LIQUIDITY_WATCH_PCT = 0.1;
export const LIQUIDITY_DANGER_PCT = 0.5;
export const LIQUIDITY_FALLBACK_WATCH_USD = 25_000;
export const LIQUIDITY_FALLBACK_DANGER_USD = 100_000;
export const LIQUIDITY_MIGRATION_MIN_RESERVE_USD = 1_000;

const fmtUsd = (n: number): string =>
  `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const fmtPct = (f: number): string => `${(f * 100).toFixed(1)}%`;

/** Pure G4 signal: events (any age) + current reserve + migration guard -> level + text. */
export function liquiditySignal(
  events: import("./coingecko.js").LiquidityEvent[],
  currentReserveUsd: number | null,
  opts: {
    otherLivePool: LiquidityInput["otherLivePool"];
    truncated: boolean;
    source: string;
    fetchedAt: string;
    nowMs?: number;
  },
): LiquidityInput {
  const nowMs = opts.nowMs ?? Date.now();
  const windowStart = nowMs - LIQUIDITY_WINDOW_MS;
  const inWindow = events.filter((e) => {
    if (e.blockTimestamp === null) return false;
    const t = Date.parse(e.blockTimestamp);
    return Number.isFinite(t) && t >= windowStart && t <= nowMs;
  });
  const adds = inWindow.filter((e) => e.kind === "add");
  const removes = inWindow.filter((e) => e.kind === "remove");
  const vol = (e: import("./coingecko.js").LiquidityEvent): number | null => {
    // The client already parsed volume_usd to a number (or null when the
    // attribute was missing/unparsable). null must stay null — Number(null)
    // is 0, and a $0 remove would silently hide an unreadable event.
    const v = e.volumeUsd;
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const addedUsd24h = adds.reduce((s, e) => s + (vol(e) ?? 0), 0);
  const removedUsd24h = removes.reduce((s, e) => s + (vol(e) ?? 0), 0);
  const unknownUsdRemoves = removes.filter((e) => vol(e) === null).length;
  let largest: import("./coingecko.js").LiquidityEvent | null = null;
  for (const e of removes) {
    const v = vol(e);
    if (v !== null && (largest === null || v > (vol(largest) ?? 0))) largest = e;
  }
  const largestRemoveUsd = largest === null ? null : vol(largest);
  const latestRemoveAt = removes
    .map((e) => e.blockTimestamp)
    .filter((t): t is string => t !== null && Number.isFinite(Date.parse(t)))
    .sort()
    .at(-1) ?? null;
  const peakReserveUsd =
    currentReserveUsd === null ? null : currentReserveUsd + removedUsd24h;
  const totalPct = peakReserveUsd !== null && peakReserveUsd > 0 ? removedUsd24h / peakReserveUsd : null;
  const largestPct =
    largestRemoveUsd !== null && peakReserveUsd !== null && peakReserveUsd > 0
      ? largestRemoveUsd / peakReserveUsd
      : null;
  const reserveTxt = currentReserveUsd === null ? "unknown" : fmtUsd(currentReserveUsd);
  const truncTxt = opts.truncated ? " (history truncated at 150 events — 24h totals are a lower bound)" : "";

  let level: LiquidityLevel;
  let text: string;
  if (removes.length === 0) {
    level = "clean";
    text =
      adds.length === 0
        ? `No liquidity events in the last 24h; current reserve ${reserveTxt}.${truncTxt}`
        : `No liquidity removed in the last 24h (${adds.length} add${adds.length > 1 ? "s" : ""}, ${fmtUsd(addedUsd24h)} added); current reserve ${reserveTxt}.${truncTxt}`;
  } else if (unknownUsdRemoves === removes.length) {
    // Removes exist but none could be sized — refuse to call it clean.
    level = "watch";
    text = `Liquidity watch: ${removes.length} remove${removes.length > 1 ? "s" : ""} in the last 24h but their USD value could not be read — sized as watch, not clean; current reserve ${reserveTxt}.${truncTxt}`;
  } else if (totalPct !== null && largestPct !== null) {
    const danger = totalPct >= LIQUIDITY_DANGER_PCT || largestPct >= LIQUIDITY_DANGER_PCT;
    const watch = totalPct >= LIQUIDITY_WATCH_PCT || largestPct >= LIQUIDITY_WATCH_PCT;
    if (danger && opts.otherLivePool) {
      level = "migrated";
      text = `Liquidity moved, not rugged: the assessed pool lost ${fmtUsd(removedUsd24h)} in 24h (${fmtPct(totalPct)} of its recent peak ${fmtUsd(peakReserveUsd ?? 0)}) but this token still trades in another live pool (${opts.otherLivePool.dexId ?? "unknown DEX"} ${opts.otherLivePool.poolAddress}, reserve ${opts.otherLivePool.reserveUsd === null ? "unknown" : fmtUsd(opts.otherLivePool.reserveUsd)}); verdict kept.${truncTxt}`;
    } else if (danger) {
      level = "danger";
      text = `Liquidity drained: ${fmtUsd(removedUsd24h)} removed in 24h (${fmtPct(totalPct)} of the pool's recent peak ${fmtUsd(peakReserveUsd ?? 0)}) in ${removes.length} remove${removes.length > 1 ? "s" : ""}, largest ${largestRemoveUsd === null ? "unknown" : fmtUsd(largestRemoveUsd)} (${largestPct === null ? "n/a" : fmtPct(largestPct)}) by ${largest?.txFrom ?? "unknown"}${latestRemoveAt ? ` at ${latestRemoveAt}` : ""}; current reserve ${reserveTxt} — pool effectively empty.${truncTxt}`;
    } else if (watch) {
      level = "watch";
      text = `Liquidity watch: ${fmtUsd(removedUsd24h)} removed in 24h (${fmtPct(totalPct)} of the pool's recent peak ${fmtUsd(peakReserveUsd ?? 0)}) in ${removes.length} remove${removes.length > 1 ? "s" : ""}, largest ${largestRemoveUsd === null ? "unknown" : fmtUsd(largestRemoveUsd)} (${largestPct === null ? "n/a" : fmtPct(largestPct)}) by ${largest?.txFrom ?? "unknown"}; current reserve ${reserveTxt}.${truncTxt}`;
    } else {
      level = "clean";
      text = `Small liquidity removals only: ${fmtUsd(removedUsd24h)} removed in 24h (${fmtPct(totalPct)} of the pool's recent peak ${fmtUsd(peakReserveUsd ?? 0)}); current reserve ${reserveTxt}.${truncTxt}`;
    }
  } else {
    // Peak unknown (no reserve): absolute fallbacks.
    const biggest = largestRemoveUsd ?? 0;
    if (biggest >= LIQUIDITY_FALLBACK_DANGER_USD || removedUsd24h >= LIQUIDITY_FALLBACK_DANGER_USD) {
      level = "danger";
      text = `Liquidity drained (reserve unknown — absolute fallback): ${fmtUsd(removedUsd24h)} removed in 24h, largest ${fmtUsd(biggest)} by ${largest?.txFrom ?? "unknown"}; current reserve could not be read, so the drain is judged on absolute size.${truncTxt}`;
    } else if (biggest >= LIQUIDITY_FALLBACK_WATCH_USD || removedUsd24h >= LIQUIDITY_FALLBACK_WATCH_USD) {
      level = "watch";
      text = `Liquidity watch (reserve unknown — absolute fallback): ${fmtUsd(removedUsd24h)} removed in 24h, largest ${fmtUsd(biggest)} by ${largest?.txFrom ?? "unknown"}; current reserve could not be read.${truncTxt}`;
    } else {
      level = "clean";
      text = `Small liquidity removals only (${fmtUsd(removedUsd24h)} in 24h); current reserve unknown.${truncTxt}`;
    }
  }
  return {
    level,
    text,
    events24h: inWindow.length,
    adds24h: adds.length,
    removes24h: removes.length,
    addedUsd24h,
    removedUsd24h,
    largestRemoveUsd,
    largestRemovePctOfPeak: largestPct,
    largestRemover: largest?.txFrom ?? null,
    latestRemoveAt,
    currentReserveUsd,
    peakReserveUsd,
    otherLivePool: opts.otherLivePool,
    totalEvents: events.length,
    truncated: opts.truncated,
    unavailableReason: null,
    source: opts.source,
    fetchedAt: opts.fetchedAt,
  };
}

/** G4 "unavailable" input: the endpoint refused this pool (DEX not tracked) or the call failed. */
export function liquidityUnavailable(reason: string, source: string, fetchedAt: string): LiquidityInput {
  return {
    level: "unavailable",
    text: `Liquidity events unavailable: ${reason} — recorded as a gap, never read as safe.`,
    events24h: 0,
    adds24h: 0,
    removes24h: 0,
    addedUsd24h: 0,
    removedUsd24h: 0,
    largestRemoveUsd: null,
    largestRemovePctOfPeak: null,
    largestRemover: null,
    latestRemoveAt: null,
    currentReserveUsd: null,
    peakReserveUsd: null,
    otherLivePool: null,
    totalEvents: 0,
    truncated: false,
    unavailableReason: reason,
    source,
    fetchedAt,
  };
}

const fmtBps = (bps: number): string => `${(bps / 100).toFixed(1)}%`;

export interface TopHoldersInput {
  /** Raw holders from GET .../top_holders (Solana max 40). */
  holders: Array<{ address: string; percentage: string }>;
  /** Top-10 share in bps, computed by cgTop10ShareBps() excluding pool accounts. null = uncomputable. */
  top10ShareBps: number | null;
  source: string;
  fetchedAt: string;
}

/**
 * Top-10 share (bps) from a CoinGecko top_holders list, excluding known
 * pool/bonding-curve accounts. `percentage` is read as PERCENT of supply.
 * Safety valve: a top-10 sum above 100% is impossible for percents, so it
 * means the payload uses a different unit (or bad data) — return null and
 * let the caller note it, instead of scoring on a misread unit.
 */
export function cgTop10ShareBps(
  holders: Array<{ address: string; percentage: string }>,
  excludeAddresses: string[] = [],
): number | null {
  const exclude = new Set(excludeAddresses);
  const kept: number[] = [];
  for (const h of holders) {
    if (exclude.has(h.address)) continue;
    const n = Number(h.percentage);
    if (!Number.isFinite(n) || n < 0) return null;
    kept.push(n);
  }
  if (kept.length === 0) return null;
  const sumPct = kept.slice(0, 10).reduce((s, v) => s + v, 0);
  if (sumPct > 100) return null; // unit mismatch / bad data — refuse, don't guess
  return Math.round(sumPct * 100);
}

export function assess(
  mint: string,
  info: TokenInfoAttrs,
  rpc: RpcMintCheck,
  topHolders?: TopHoldersInput | null,
  extras?: { momentum?: MomentumInput | null; smartMoney?: SmartMoneyInput | null; liquidity?: LiquidityInput | null },
): Assessment {
  const reasons: string[] = [];
  const assessedAt = new Date().toISOString();
  const momentum = extras?.momentum ?? null;
  const smartMoney = extras?.smartMoney ?? null;
  const liquidity = extras?.liquidity ?? null;
  const signals: Assessment["signals"] = {
    gtScore: info.gt_score,
    honeypot: info.is_honeypot,
    mintAuthorityCg: info.mint_authority,
    freezeAuthorityCg: info.freeze_authority,
    mintAuthorityRpc: rpc.parsed ? rpc.mintAuthority : undefined,
    freezeAuthorityRpc: rpc.parsed ? rpc.freezeAuthority : undefined,
    rpcParsed: rpc.parsed,
    top10ShareBpsRpc: rpc.top10ShareBps,
    top10Cg: info.holders?.distribution_percentage?.top_10 ?? null,
    top10CgHoldersBps: topHolders?.top10ShareBps ?? null,
    topHoldersSource: topHolders ? `${topHolders.source} @ ${topHolders.fetchedAt}` : null,
    gtVerified: info.gt_verified,
    graduated: info.launchpad_details?.completed ?? null,
    developerHoldingPct: info.developer_holding_percentage ?? null,
    momentum,
    smartMoney,
    liquidity,
  };

  // 0) Unparsed RPC data — refuse to judge, and say WHY (429 vs Token-2022).
  if (!rpc.parsed) {
    const why = rpc.error
      ? `Solana RPC check failed: ${rpc.error}.`
      : "Solana RPC could not parse the mint account (Token-2022 extensions?) — authorities unknown.";
    reasons.push(`${why} Manual review required; the token will be re-assessed next cycle (only FAIL verdicts are permanent).`);
    return { mint, verdict: "NEEDS_REVIEW", score: null, reasons, signals, assessedAt };
  }
  if (rpc.error && rpc.parsed) reasons.push(`RPC note: ${rpc.error}`);

  // 1) Source conflict is a signal, not a bug to hide: no final score.
  const mintConflict =
    (info.mint_authority === "no" && rpc.mintAuthority !== null) ||
    (info.mint_authority === "yes" && rpc.mintAuthority === null);
  const freezeConflict =
    (info.freeze_authority === "no" && rpc.freezeAuthority !== null) ||
    (info.freeze_authority === "yes" && rpc.freezeAuthority === null);
  if (mintConflict || freezeConflict) {
    if (mintConflict)
      reasons.push(
        `⚠️ CONFLICT on mint authority — CoinGecko says "${info.mint_authority}", Solana RPC says ${rpc.mintAuthority === null ? "revoked (null)" : `live (${rpc.mintAuthority})`}. No final score until resolved.`,
      );
    if (freezeConflict)
      reasons.push(
        `⚠️ CONFLICT on freeze authority — CoinGecko says "${info.freeze_authority}", Solana RPC says ${rpc.freezeAuthority === null ? "revoked (null)" : `live (${rpc.freezeAuthority})`}. No final score until resolved.`,
      );
    return { mint, verdict: "CONFLICT", score: null, reasons, signals, assessedAt };
  }

  // 1b) Concentration conflict: CoinGecko top_holders vs Solana RPC disagree
  // materially (>20pp) on the top-10 share (both excluding pool accounts).
  // A conflict is the SAFE failure mode here — no final score — because a
  // large gap means one of the two concentration readings is wrong (or the
  // pool vault is counted on one side), and a wrong concentration call is
  // exactly what turns a PASS into a bad recommendation.
  const cgHoldersBps = topHolders?.top10ShareBps ?? null;
  if (cgHoldersBps !== null && rpc.top10ShareBps !== null && Math.abs(cgHoldersBps - rpc.top10ShareBps) > 2000) {
    reasons.push(
      `⚠️ CONFLICT on top-10 concentration — CoinGecko top holders say ${fmtBps(cgHoldersBps)}, Solana RPC says ${fmtBps(rpc.top10ShareBps)} (both excl. pool accounts). No final score until resolved.`,
    );
    return { mint, verdict: "CONFLICT", score: null, reasons, signals, assessedAt };
  }

  // 2) Hard fails. Concentration uses RPC top-10 when available; when the
  // public RPC throttles getTokenLargestAccounts, fall back to CoinGecko's
  // holders.distribution_percentage (Beta, labelled as such) — never fail
  // the whole assessment over one throttled method.
  let fail = false;
  const cgTop10 = info.holders?.distribution_percentage?.top_10 ?? null;
  const cgTop10Bps = cgTop10 !== null && cgTop10 !== "" && Number.isFinite(Number(cgTop10))
    ? Math.round(Number(cgTop10) * 100)
    : null;
  // Concentration precedence: RPC (excl. pool) > CoinGecko top_holders
  // (addresses, excl. pool) > CoinGecko token/info distribution (Beta).
  const top10Bps = rpc.top10ShareBps ?? cgHoldersBps ?? cgTop10Bps;
  const concentrationSource =
    rpc.top10ShareBps !== null
      ? "Solana RPC (excl. pool accounts)"
      : cgHoldersBps !== null
        ? "CoinGecko top_holders (Analyst, excl. pool accounts)"
        : cgTop10Bps !== null
          ? "CoinGecko token/info distribution (Beta)"
          : "unknown";
  if (info.is_honeypot === "yes") {
    reasons.push("FAIL — CoinGecko flags this token as a honeypot (is_honeypot: yes).");
    fail = true;
  }
  if (rpc.mintAuthority !== null) {
    reasons.push(`FAIL — mint authority still live on-chain (${rpc.mintAuthority}): supply can be inflated.`);
    fail = true;
  }
  if (info.gt_score !== null && info.gt_score < config.minGtScore) {
    reasons.push(`FAIL — GT Score ${info.gt_score.toFixed(1)} below threshold ${config.minGtScore}.`);
    fail = true;
  }
  if (info.gt_score === null) {
    reasons.push("FAIL — no GT Score available for this token yet (too new / no data) — cannot pass without a measured score.");
    fail = true;
  }
  if (top10Bps !== null && top10Bps > config.maxTop10ShareBps) {
    reasons.push(
      `FAIL — top-10 holders hold ${fmtBps(top10Bps)} of supply (source: ${concentrationSource}), above ${fmtBps(config.maxTop10ShareBps)} cap.`,
    );
    fail = true;
  }
  // Independent CoinGecko top_holders gate: even when the RPC reading is
  // under the cap, a CoinGecko top-10 (excl. pool accounts) above the cap
  // fails the token. (If the two readings differed by >20pp the verdict
  // above already returned CONFLICT, so this only fires when they roughly
  // agree — or when the RPC reading was unavailable.)
  if (cgHoldersBps !== null && cgHoldersBps > config.maxTop10ShareBps && top10Bps !== cgHoldersBps) {
    reasons.push(
      `FAIL — CoinGecko top holders (excl. pool accounts) hold ${fmtBps(cgHoldersBps)} of supply, above ${fmtBps(config.maxTop10ShareBps)} cap.`,
    );
    fail = true;
  }
  if (topHolders && topHolders.top10ShareBps === null && topHolders.holders.length > 0) {
    reasons.push("Note — CoinGecko top_holders returned but the top-10 share could not be computed (unparsable percentages / unit mismatch); concentration from RPC/distribution only.");
  }
  // G4 — liquidity drain (hard FAIL, the only G4 effect that flips a
  // verdict, and only on measured evidence): a danger-level drain means
  // the pool lost >= 50% of its recent peak liquidity in 24h AND the
  // token has no other live pool (the migration guard already ran — a
  // drain with another live pool reads as `migrated`, not `danger`).
  if (liquidity && liquidity.level === "danger") {
    reasons.push(`FAIL — ${liquidity.text}`);
    fail = true;
  }
  if (top10Bps === null) {
    reasons.push("Concentration unknown — neither Solana RPC nor CoinGecko reported a top-10 share.");
  }
  // Degraded-data note goes AFTER the fail reasons, so reasons[0] is always
  // the decisive reason, never a footnote.
  if (rpc.largestError) {
    reasons.push(`Note — RPC holder list unavailable; concentration uses ${concentrationSource}.`);
  }

  // 3) Score: start from GT Score, deduct for measured risks.
  let score = info.gt_score ?? 50;
  if (rpc.freezeAuthority !== null) {
    score -= 25;
    reasons.push("−25 — freeze authority still live on-chain: holders can be frozen.");
  }
  if (info.is_honeypot === "unknown") {
    score -= 10;
    reasons.push("−10 — honeypot status unknown (is_honeypot: unknown) — not proven safe.");
  }
  if (info.gt_verified === false) {
    score -= 5;
    reasons.push("−5 — metadata NOT verified by CoinGecko (gt_verified: false); name/symbol/socials may be spoofed.");
  }
  if (info.launchpad_details && info.launchpad_details.completed === false) {
    score -= 10;
    reasons.push(
      `−10 — token has not graduated from its launchpad (graduation ${info.launchpad_details.graduation_percentage ?? "?"}%): liquidity still sits on the bonding curve, migration risk.`,
    );
  }
  if (signals.developerHoldingPct !== null && Number(signals.developerHoldingPct) > 10) {
    score -= 10;
    reasons.push(`−10 — developer still holds ${signals.developerHoldingPct}% of supply.`);
  }
  if (top10Bps !== null && top10Bps > 3000) {
    score -= 10;
    reasons.push(`−10 — top-10 concentration ${fmtBps(top10Bps)} (source: ${concentrationSource}) is elevated.`);
  }
  if (top10Bps === null) {
    score -= 10;
    reasons.push("−10 — holder concentration unknown (no RPC top-10, no CoinGecko distribution).");
  }
  // G3 — momentum (bounded ±5, never flips a verdict: verdicts are decided
  // by the hard gates above, not by the score). Only when the pool row
  // carried trades; minutes-old pools read as lifetime buyer share.
  if (momentum) {
    const m = momentum.momentumScore;
    const sharePct = momentum.buyShare === null ? "n/a" : `${(momentum.buyShare * 100).toFixed(0)}%`;
    const accelTxt = momentum.accel === null ? "n/a" : `${momentum.accel.toFixed(2)}×`;
    const pcTxt = momentum.priceChange6hPct === null ? "n/a" : `${momentum.priceChange6hPct > 0 ? "+" : ""}${momentum.priceChange6hPct.toFixed(1)}%`;
    if (m >= 60) {
      score += 5;
      reasons.push(`+5 — momentum ${m}/100: buyers were ${sharePct} of unique traders (1h+6h), last-hour volume ${accelTxt} its 24h average, price ${pcTxt} over 6h.`);
    } else if (m <= 40) {
      score -= 5;
      reasons.push(`−5 — momentum ${m}/100: buyers were ${sharePct} of unique traders (1h+6h), last-hour volume ${accelTxt} its 24h average, price ${pcTxt} over 6h.`);
    } else {
      reasons.push(`Momentum ${m}/100 (neutral): buyers were ${sharePct} of unique traders (1h+6h), last-hour volume ${accelTxt} its 24h average, price ${pcTxt} over 6h.`);
    }
  }
  // G1 — smart money (PASS-only, downgrade-only). "buying"/"holding"/"none"
  // add 0 — the one-line verdict is the reinforcement, not points. "mixed"
  // subtracts 5, "out" subtracts 10. This can never raise a score and, since
  // it only ever runs on an already-PASS token, can never turn a FAIL into
  // a PASS.
  if (smartMoney) {
    if (smartMoney.verdict === "mixed") {
      score -= 5;
      reasons.push(`−5 — ${smartMoney.text}.`);
    } else if (smartMoney.verdict === "out") {
      score -= 10;
      reasons.push(`−10 — ${smartMoney.text}.`);
    } else {
      reasons.push(`${smartMoney.text}.`);
    }
    const proven = smartMoney.wallets.filter((w) => w.label === "proven_trader");
    if (proven.length) {
      reasons.push(`${proven.length} proven trader${proven.length > 1 ? "s" : ""} among profiled top traders: ${proven.map((w) => `${w.stance} (win rate ${w.winRate === null ? "n/a" : `${(w.winRate * 100).toFixed(0)}%`})`).join("; ")}.`);
    }
    reasons.push(`${smartMoney.stillHolding} of ${smartMoney.realTraders} real top traders hold this token now (${smartMoney.likelyBots} likely bots + ${smartMoney.neverBought} never-bought skipped).`);
  }
  // G4 — liquidity events (PASS-only). `danger` already flipped the
  // verdict above; the score still drops 15 (the FAIL reason carries the
  // measured amounts, so this line stays short). `watch` and `migrated`
  // subtract 5; `clean` and `unavailable` add 0 with a reason line.
  if (liquidity) {
    if (liquidity.level === "watch") {
      score -= 5;
      reasons.push(`−5 — ${liquidity.text}`);
    } else if (liquidity.level === "danger") {
      score -= 15;
      reasons.push("−15 — liquidity drain (see the FAIL reason above for the measured amounts).");
    } else if (liquidity.level === "migrated") {
      score -= 5;
      reasons.push(`−5 — ${liquidity.text}`);
    } else {
      reasons.push(`${liquidity.text}`);
    }
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  if (fail) {
    return { mint, verdict: "FAIL", score, reasons, signals, assessedAt };
  }
  reasons.unshift(`PASS — score ${score}/100: GT Score ${info.gt_score?.toFixed(1) ?? "n/a"}, mint+freeze authorities revoked on-chain, honeypot ${info.is_honeypot}.`);
  return { mint, verdict: "PASS", score, reasons, signals, assessedAt };
}
