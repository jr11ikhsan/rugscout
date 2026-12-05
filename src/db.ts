// RugScout storage — SQLite via Node's built-in node:sqlite (no native deps).
// Tables: pools (seen), tokens (permanent per-mint verdict), decisions (audit log),
// calls_log (quota audit), briefs (daily briefs). Data dir is gitignored.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import type { Assessment, MomentumInput, SmartMoneyInput, LiquidityInput } from "./score.js";
import type { CallRecord, LiquidityEvent } from "./coingecko.js";

let db: DatabaseSync | null = null;

export function openDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(config.dataDir, { recursive: true });
  db = new DatabaseSync(join(config.dataDir, "rugscout.sqlite"));
  // Serve + one-shot commands (outcome, liquidity-watch) write
  // concurrently; wait up to 10s on a locked DB instead of failing fast.
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pools (
      pool_address TEXT PRIMARY KEY,
      mint TEXT NOT NULL,
      quote_mint TEXT,
      dex TEXT,
      name TEXT,
      reserve_usd REAL,
      fdv_usd REAL,
      pool_created_at TEXT,
      first_seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tokens (
      mint TEXT PRIMARY KEY,
      name TEXT,
      symbol TEXT,
      verdict TEXT NOT NULL,
      score INTEGER,
      reasons_json TEXT NOT NULL,
      signals_json TEXT NOT NULL,
      gt_score REAL,
      honeypot TEXT,
      pool_address TEXT,
      assessed_at TEXT NOT NULL,
      price_usd TEXT,
      price_fetched_at TEXT,
      price_source TEXT
    );
    CREATE TABLE IF NOT EXISTS decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id TEXT NOT NULL,
      mint TEXT NOT NULL,
      pool_address TEXT,
      verdict TEXT NOT NULL,
      score INTEGER,
      reasons_json TEXT NOT NULL,
      decided_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS calls_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id TEXT,
      endpoint TEXT NOT NULL,
      status INTEGER NOT NULL,
      ms INTEGER NOT NULL,
      credits INTEGER NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS briefs (
      date TEXT PRIMARY KEY,
      markdown TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS top_holders (
      mint TEXT PRIMARY KEY,
      holders_json TEXT NOT NULL,
      top10_share_bps INTEGER,
      holder_count INTEGER NOT NULL,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS momentum (
      mint TEXT PRIMARY KEY,
      buyers INTEGER,
      sellers INTEGER,
      buys INTEGER,
      sells INTEGER,
      buy_share REAL,
      momentum_score INTEGER NOT NULL,
      accel REAL,
      price_change_6h_pct REAL,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS smart_money (
      mint TEXT PRIMARY KEY,
      verdict TEXT NOT NULL,
      text TEXT NOT NULL,
      scanned INTEGER NOT NULL,
      likely_bots INTEGER NOT NULL,
      never_bought INTEGER NOT NULL,
      real_traders INTEGER NOT NULL,
      still_holding INTEGER NOT NULL,
      wallets_json TEXT NOT NULL,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS liquidity_events (
      pool_address TEXT PRIMARY KEY,
      mint TEXT NOT NULL,
      level TEXT NOT NULL,
      text TEXT NOT NULL,
      events_json TEXT NOT NULL,
      events_24h INTEGER NOT NULL,
      adds_24h INTEGER NOT NULL,
      removes_24h INTEGER NOT NULL,
      added_usd_24h REAL NOT NULL,
      removed_usd_24h REAL NOT NULL,
      largest_remove_usd REAL,
      largest_remove_pct REAL,
      largest_remover TEXT,
      latest_remove_at TEXT,
      current_reserve_usd REAL,
      peak_reserve_usd REAL,
      other_live_pool_json TEXT,
      truncated INTEGER NOT NULL,
      unavailable_reason TEXT,
      source TEXT NOT NULL,
      fetched_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cycles (
      cycle_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      discovered INTEGER DEFAULT 0,
      candidates INTEGER DEFAULT 0,
      passed INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      conflicts INTEGER DEFAULT 0,
      needs_review INTEGER DEFAULT 0,
      skipped_already_assessed INTEGER DEFAULT 0,
      credits_used INTEGER DEFAULT 0,
      mode TEXT
    );
    CREATE TABLE IF NOT EXISTS outcomes (
      mint TEXT PRIMARY KEY,
      decision_id INTEGER,
      cycle_id TEXT,
      decided_at TEXT NOT NULL,
      due_at TEXT NOT NULL,
      outcome TEXT NOT NULL,
      final INTEGER NOT NULL,
      checked_at TEXT NOT NULL,
      price_at_verdict REAL,
      price_at_check REAL,
      reserve_at_verdict REAL,
      reserve_at_check REAL,
      lead_time_minutes REAL,
      evidence_json TEXT NOT NULL,
      notes TEXT NOT NULL
    );
  `);
  return db;
}

export interface TopHoldersRow {
  mint: string;
  holders: Array<{ address: string; percentage: string }>;
  top10ShareBps: number | null;
  holderCount: number;
  source: string;
  fetchedAt: string;
}

export function saveTopHolders(
  mint: string,
  holders: Array<{ address: string; percentage: string }>,
  top10ShareBps: number | null,
  source: string,
  fetchedAt: string,
): void {
  openDb()
    .prepare(
      `INSERT INTO top_holders (mint, holders_json, top10_share_bps, holder_count, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(mint) DO UPDATE SET holders_json=excluded.holders_json,
         top10_share_bps=excluded.top10_share_bps, holder_count=excluded.holder_count,
         source=excluded.source, fetched_at=excluded.fetched_at`,
    )
    .run(mint, JSON.stringify(holders), top10ShareBps, holders.length, source, fetchedAt);
}

export function getTopHolders(mint: string): TopHoldersRow | null {
  const row = openDb()
    .prepare("SELECT * FROM top_holders WHERE mint = ?")
    .get(mint) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    mint: row.mint as string,
    holders: JSON.parse(row.holders_json as string),
    top10ShareBps: row.top10_share_bps as number | null,
    holderCount: row.holder_count as number,
    source: row.source as string,
    fetchedAt: row.fetched_at as string,
  };
}

export function saveMomentum(mint: string, m: MomentumInput): void {
  openDb()
    .prepare(
      `INSERT INTO momentum (mint, buyers, sellers, buys, sells, buy_share, momentum_score, accel, price_change_6h_pct, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mint) DO UPDATE SET buyers=excluded.buyers, sellers=excluded.sellers,
         buys=excluded.buys, sells=excluded.sells, buy_share=excluded.buy_share,
         momentum_score=excluded.momentum_score, accel=excluded.accel,
         price_change_6h_pct=excluded.price_change_6h_pct, source=excluded.source,
         fetched_at=excluded.fetched_at`,
    )
    .run(mint, m.buyers, m.sellers, m.buys, m.sells, m.buyShare, m.momentumScore, m.accel, m.priceChange6hPct, m.source, m.fetchedAt);
}

export function getMomentum(mint: string): MomentumInput | null {
  const row = openDb()
    .prepare("SELECT * FROM momentum WHERE mint = ?")
    .get(mint) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    buyers: row.buyers as number | null,
    sellers: row.sellers as number | null,
    buys: row.buys as number | null,
    sells: row.sells as number | null,
    buyShare: row.buy_share as number | null,
    momentumScore: row.momentum_score as number,
    accel: row.accel as number | null,
    priceChange6hPct: row.price_change_6h_pct as number | null,
    source: row.source as string,
    fetchedAt: row.fetched_at as string,
  };
}

export function saveSmartMoney(mint: string, sm: SmartMoneyInput): void {
  openDb()
    .prepare(
      `INSERT INTO smart_money (mint, verdict, text, scanned, likely_bots, never_bought, real_traders, still_holding, wallets_json, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mint) DO UPDATE SET verdict=excluded.verdict, text=excluded.text,
         scanned=excluded.scanned, likely_bots=excluded.likely_bots,
         never_bought=excluded.never_bought, real_traders=excluded.real_traders,
         still_holding=excluded.still_holding, wallets_json=excluded.wallets_json,
         source=excluded.source, fetched_at=excluded.fetched_at`,
    )
    .run(mint, sm.verdict, sm.text, sm.scanned, sm.likelyBots, sm.neverBought, sm.realTraders, sm.stillHolding, JSON.stringify(sm.wallets), sm.source, sm.fetchedAt);
}

export function getSmartMoney(mint: string): SmartMoneyInput | null {
  const row = openDb()
    .prepare("SELECT * FROM smart_money WHERE mint = ?")
    .get(mint) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    verdict: row.verdict as string,
    text: row.text as string,
    scanned: row.scanned as number,
    likelyBots: row.likely_bots as number,
    neverBought: row.never_bought as number,
    realTraders: row.real_traders as number,
    stillHolding: row.still_holding as number,
    wallets: JSON.parse(row.wallets_json as string),
    source: row.source as string,
    fetchedAt: row.fetched_at as string,
  };
}

export function saveLiquidity(poolAddress: string, mint: string, liq: LiquidityInput, events: LiquidityEvent[]): void {
  openDb()
    .prepare(
      `INSERT INTO liquidity_events (pool_address, mint, level, text, events_json, events_24h, adds_24h, removes_24h, added_usd_24h, removed_usd_24h, largest_remove_usd, largest_remove_pct, largest_remover, latest_remove_at, current_reserve_usd, peak_reserve_usd, other_live_pool_json, truncated, unavailable_reason, source, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pool_address) DO UPDATE SET mint=excluded.mint, level=excluded.level,
         text=excluded.text, events_json=excluded.events_json, events_24h=excluded.events_24h,
         adds_24h=excluded.adds_24h, removes_24h=excluded.removes_24h,
         added_usd_24h=excluded.added_usd_24h, removed_usd_24h=excluded.removed_usd_24h,
         largest_remove_usd=excluded.largest_remove_usd, largest_remove_pct=excluded.largest_remove_pct,
         largest_remover=excluded.largest_remover, latest_remove_at=excluded.latest_remove_at,
         current_reserve_usd=excluded.current_reserve_usd, peak_reserve_usd=excluded.peak_reserve_usd,
         other_live_pool_json=excluded.other_live_pool_json, truncated=excluded.truncated,
         unavailable_reason=excluded.unavailable_reason,
         source=excluded.source, fetched_at=excluded.fetched_at`,
    )
    .run(
      poolAddress, mint, liq.level, liq.text, JSON.stringify(events), liq.events24h, liq.adds24h, liq.removes24h,
      liq.addedUsd24h, liq.removedUsd24h, liq.largestRemoveUsd, liq.largestRemovePctOfPeak,
      liq.largestRemover, liq.latestRemoveAt, liq.currentReserveUsd, liq.peakReserveUsd,
      liq.otherLivePool === null ? null : JSON.stringify(liq.otherLivePool),
      liq.truncated ? 1 : 0, liq.unavailableReason, liq.source, liq.fetchedAt,
    );
}

export interface LiquidityRow extends LiquidityInput {
  poolAddress: string;
  mint: string;
}

function liquidityRowFromDb(row: Record<string, unknown>): LiquidityRow {
  return {
    poolAddress: row.pool_address as string,
    mint: row.mint as string,
    level: row.level as LiquidityInput["level"],
    text: row.text as string,
    events24h: row.events_24h as number,
    adds24h: row.adds_24h as number,
    removes24h: row.removes_24h as number,
    addedUsd24h: row.added_usd_24h as number,
    removedUsd24h: row.removed_usd_24h as number,
    largestRemoveUsd: row.largest_remove_usd as number | null,
    largestRemovePctOfPeak: row.largest_remove_pct as number | null,
    largestRemover: row.largest_remover as string | null,
    latestRemoveAt: row.latest_remove_at as string | null,
    currentReserveUsd: row.current_reserve_usd as number | null,
    peakReserveUsd: row.peak_reserve_usd as number | null,
    otherLivePool: row.other_live_pool_json === null ? null : JSON.parse(row.other_live_pool_json as string),
    totalEvents: (JSON.parse(row.events_json as string) as unknown[]).length,
    truncated: (row.truncated as number) === 1,
    unavailableReason: row.unavailable_reason as string | null,
    source: row.source as string,
    fetchedAt: row.fetched_at as string,
  };
}

/** Raw liquidity events for a mint (newest first as stored) — G19 needs the tx hash of the largest remove. */
export function getLiquidityEvents(mint: string): LiquidityEvent[] {
  const row = openDb()
    .prepare("SELECT events_json FROM liquidity_events WHERE mint = ? ORDER BY fetched_at DESC LIMIT 1")
    .get(mint) as { events_json: string } | undefined;
  if (!row) return [];
  return JSON.parse(row.events_json) as LiquidityEvent[];
}

/** Latest liquidity measurement for a mint (by fetched_at). */
export function getLiquidity(mint: string): LiquidityRow | null {
  const row = openDb()
    .prepare("SELECT * FROM liquidity_events WHERE mint = ? ORDER BY fetched_at DESC LIMIT 1")
    .get(mint) as Record<string, unknown> | undefined;
  if (!row) return null;
  return liquidityRowFromDb(row);
}

/** Pool row (dex + discovery-time reserve) for the G4 denominator fallback. */
export function getPool(poolAddress: string): { poolAddress: string; mint: string; dex: string | null; reserveUsd: number | null; poolCreatedAt: string | null } | null {
  const row = openDb()
    .prepare("SELECT pool_address, mint, dex, reserve_usd, pool_created_at FROM pools WHERE pool_address = ?")
    .get(poolAddress) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    poolAddress: row.pool_address as string,
    mint: row.mint as string,
    dex: row.dex as string | null,
    reserveUsd: row.reserve_usd as number | null,
    poolCreatedAt: row.pool_created_at as string | null,
  };
}

export interface TokenRow {
  mint: string;
  name: string | null;
  symbol: string | null;
  verdict: string;
  score: number | null;
  reasons: string[];
  signals: Record<string, unknown>;
  gt_score: number | null;
  honeypot: string | null;
  pool_address: string | null;
  assessed_at: string;
  price_usd: string | null;
  price_fetched_at: string | null;
  price_source: string | null;
  topHolders: TopHoldersRow | null;
  momentum: MomentumInput | null;
  smartMoney: SmartMoneyInput | null;
  liquidity: LiquidityRow | null;
}

export function getToken(mint: string): TokenRow | null {
  const row = openDb()
    .prepare("SELECT * FROM tokens WHERE mint = ?")
    .get(mint) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    mint: row.mint as string,
    name: row.name as string | null,
    symbol: row.symbol as string | null,
    verdict: row.verdict as string,
    score: row.score as number | null,
    reasons: JSON.parse(row.reasons_json as string),
    signals: JSON.parse(row.signals_json as string),
    gt_score: row.gt_score as number | null,
    honeypot: row.honeypot as string | null,
    pool_address: row.pool_address as string | null,
    assessed_at: row.assessed_at as string,
    price_usd: row.price_usd as string | null,
    price_fetched_at: row.price_fetched_at as string | null,
    price_source: row.price_source as string | null,
    topHolders: getTopHolders(mint),
    momentum: getMomentum(mint),
    smartMoney: getSmartMoney(mint),
    liquidity: getLiquidity(mint),
  };
}

export function saveAssessment(a: Assessment, meta: { name: string | null; symbol: string | null; poolAddress: string | null }): void {
  openDb()
    .prepare(
      `INSERT INTO tokens (mint, name, symbol, verdict, score, reasons_json, signals_json, gt_score, honeypot, pool_address, assessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mint) DO UPDATE SET verdict=excluded.verdict, score=excluded.score,
         reasons_json=excluded.reasons_json, signals_json=excluded.signals_json,
         gt_score=excluded.gt_score, honeypot=excluded.honeypot, assessed_at=excluded.assessed_at`,
    )
    .run(
      a.mint, meta.name, meta.symbol, a.verdict, a.score,
      JSON.stringify(a.reasons), JSON.stringify(a.signals),
      a.signals.gtScore, a.signals.honeypot, meta.poolAddress, a.assessedAt,
    );
}

export function logDecision(cycleId: string, a: Assessment, poolAddress: string | null): void {
  openDb()
    .prepare("INSERT INTO decisions (cycle_id, mint, pool_address, verdict, score, reasons_json, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(cycleId, a.mint, poolAddress, a.verdict, a.score, JSON.stringify(a.reasons), a.assessedAt);
}

export function logCalls(cycleId: string, calls: CallRecord[]): void {
  const stmt = openDb().prepare("INSERT INTO calls_log (cycle_id, endpoint, status, ms, credits, at) VALUES (?, ?, ?, ?, ?, ?)");
  for (const c of calls) stmt.run(cycleId, c.endpoint, c.status, c.ms, c.credits, c.at);
}

export function recordPool(p: { poolAddress: string; mint: string; quoteMint: string | null; dex: string | null; name: string; reserveUsd: number | null; fdvUsd: number | null; poolCreatedAt: string | null }): void {
  openDb()
    .prepare(
      `INSERT OR IGNORE INTO pools (pool_address, mint, quote_mint, dex, name, reserve_usd, fdv_usd, pool_created_at, first_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(p.poolAddress, p.mint, p.quoteMint, p.dex, p.name, p.reserveUsd, p.fdvUsd, p.poolCreatedAt, new Date().toISOString());
}

export function listWatchlist(): TokenRow[] {
  const rows = openDb().prepare("SELECT * FROM tokens ORDER BY assessed_at DESC").all() as Record<string, unknown>[];
  const thRows = openDb().prepare("SELECT * FROM top_holders").all() as Record<string, unknown>[];
  const thByMint = new Map<string, TopHoldersRow>(
    thRows.map((r) => [
      r.mint as string,
      {
        mint: r.mint as string,
        holders: JSON.parse(r.holders_json as string),
        top10ShareBps: r.top10_share_bps as number | null,
        holderCount: r.holder_count as number,
        source: r.source as string,
        fetchedAt: r.fetched_at as string,
      },
    ]),
  );
  const momRows = openDb().prepare("SELECT * FROM momentum").all() as Record<string, unknown>[];
  const momByMint = new Map<string, MomentumInput>(
    momRows.map((r) => [
      r.mint as string,
      {
        buyers: r.buyers as number | null,
        sellers: r.sellers as number | null,
        buys: r.buys as number | null,
        sells: r.sells as number | null,
        buyShare: r.buy_share as number | null,
        momentumScore: r.momentum_score as number,
        accel: r.accel as number | null,
        priceChange6hPct: r.price_change_6h_pct as number | null,
        source: r.source as string,
        fetchedAt: r.fetched_at as string,
      },
    ]),
  );
  const smRows = openDb().prepare("SELECT * FROM smart_money").all() as Record<string, unknown>[];
  const smByMint = new Map<string, SmartMoneyInput>(
    smRows.map((r) => [
      r.mint as string,
      {
        verdict: r.verdict as string,
        text: r.text as string,
        scanned: r.scanned as number,
        likelyBots: r.likely_bots as number,
        neverBought: r.never_bought as number,
        realTraders: r.real_traders as number,
        stillHolding: r.still_holding as number,
        wallets: JSON.parse(r.wallets_json as string),
        source: r.source as string,
        fetchedAt: r.fetched_at as string,
      },
    ]),
  );
  const liqRows = openDb().prepare("SELECT * FROM liquidity_events ORDER BY fetched_at ASC").all() as Record<string, unknown>[];
  const liqByMint = new Map<string, LiquidityRow>(
    liqRows.map((r) => [r.mint as string, liquidityRowFromDb(r)]),
  );
  return rows.map((row) => ({
    mint: row.mint as string,
    name: row.name as string | null,
    symbol: row.symbol as string | null,
    verdict: row.verdict as string,
    score: row.score as number | null,
    reasons: JSON.parse(row.reasons_json as string),
    signals: JSON.parse(row.signals_json as string),
    gt_score: row.gt_score as number | null,
    honeypot: row.honeypot as string | null,
    pool_address: row.pool_address as string | null,
    assessed_at: row.assessed_at as string,
    price_usd: row.price_usd as string | null,
    price_fetched_at: row.price_fetched_at as string | null,
    price_source: row.price_source as string | null,
    topHolders: thByMint.get(row.mint as string) ?? null,
    momentum: momByMint.get(row.mint as string) ?? null,
    smartMoney: smByMint.get(row.mint as string) ?? null,
    liquidity: liqByMint.get(row.mint as string) ?? null,
  }));
}

export function listDecisions(limit = 100): Array<Record<string, unknown>> {
  return openDb()
    .prepare("SELECT cycle_id, mint, pool_address, verdict, score, reasons_json, decided_at FROM decisions ORDER BY id DESC LIMIT ?")
    .all(limit) as Array<Record<string, unknown>>;
}

export function quotaSummary(): { totalCalls: number; totalCredits: number; byEndpoint: Array<{ endpoint: string; calls: number; credits: number }> } {
  const d = openDb();
  const total = d.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(credits),0) AS cr FROM calls_log").get() as { c: number; cr: number };
  const byEndpoint = d.prepare("SELECT endpoint, COUNT(*) AS calls, COALESCE(SUM(credits),0) AS credits FROM calls_log GROUP BY endpoint ORDER BY calls DESC").all() as Array<{ endpoint: string; calls: number; credits: number }>;
  return { totalCalls: total.c, totalCredits: total.cr, byEndpoint };
}

export function saveBrief(date: string, markdown: string, summary: unknown): void {
  openDb()
    .prepare("INSERT OR REPLACE INTO briefs (date, markdown, summary_json, created_at) VALUES (?, ?, ?, ?)")
    .run(date, markdown, JSON.stringify(summary), new Date().toISOString());
}

export function getBrief(date: string): { markdown: string; summary: unknown } | null {
  const row = openDb().prepare("SELECT markdown, summary_json FROM briefs WHERE date = ?").get(date) as { markdown: string; summary_json: string } | undefined;
  if (!row) return null;
  return { markdown: row.markdown, summary: JSON.parse(row.summary_json) };
}

export function updatePrices(prices: Record<string, string>, source: string, fetchedAt: string): void {
  const stmt = openDb().prepare("UPDATE tokens SET price_usd = ?, price_fetched_at = ?, price_source = ? WHERE mint = ?");
  for (const [mint, price] of Object.entries(prices)) stmt.run(price, fetchedAt, source, mint);
}

export function startCycle(cycleId: string, mode: string): void {
  openDb().prepare("INSERT INTO cycles (cycle_id, started_at, mode) VALUES (?, ?, ?)").run(cycleId, new Date().toISOString(), mode);
}

export function finishCycle(cycleId: string, stats: { discovered: number; candidates: number; passed: number; failed: number; conflicts: number; needsReview: number; skipped: number; credits: number }): void {
  openDb()
    .prepare(
      `UPDATE cycles SET finished_at = ?, discovered = ?, candidates = ?, passed = ?, failed = ?,
       conflicts = ?, needs_review = ?, skipped_already_assessed = ?, credits_used = ? WHERE cycle_id = ?`,
    )
    .run(new Date().toISOString(), stats.discovered, stats.candidates, stats.passed, stats.failed, stats.conflicts, stats.needsReview, stats.skipped, stats.credits, cycleId);
}

export function listTokensByVerdict(verdict: string): Array<{ mint: string; name: string | null; symbol: string | null; pool_address: string | null }> {
  return openDb()
    .prepare("SELECT mint, name, symbol, pool_address FROM tokens WHERE verdict = ? ORDER BY assessed_at ASC")
    .all(verdict) as Array<{ mint: string; name: string | null; symbol: string | null; pool_address: string | null }>;
}

export function firstCycleAt(): string | null {
  const row = openDb().prepare("SELECT MIN(started_at) AS first FROM cycles").get() as { first: string | null };
  return row.first;
}

export function listCycles(limit = 20): Array<Record<string, unknown>> {
  return openDb().prepare("SELECT * FROM cycles ORDER BY started_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
}

/* ------------------------------------------------------- G19: outcomes */

export type OutcomeValue = "RUN" | "RUG" | "PENDING" | "UNKNOWN";

export interface OutcomeRow {
  mint: string;
  decisionId: number | null;
  cycleId: string | null;
  decidedAt: string;
  dueAt: string;
  outcome: OutcomeValue;
  /** 1 = window elapsed, or terminal RUG — will not change on re-run. 0 = early/provisional call, re-checked at +24h. */
  final: boolean;
  checkedAt: string;
  priceAtVerdict: number | null;
  priceAtCheck: number | null;
  reserveAtVerdict: number | null;
  reserveAtCheck: number | null;
  leadTimeMinutes: number | null;
  evidence: Record<string, unknown>;
  notes: string;
}

const OUTCOME_COLS =
  "mint, decision_id, cycle_id, decided_at, due_at, outcome, final, checked_at, price_at_verdict, price_at_check, reserve_at_verdict, reserve_at_check, lead_time_minutes, evidence_json, notes";

function outcomeRowFromDb(row: Record<string, unknown>): OutcomeRow {
  return {
    mint: row.mint as string,
    decisionId: row.decision_id as number | null,
    cycleId: row.cycle_id as string | null,
    decidedAt: row.decided_at as string,
    dueAt: row.due_at as string,
    outcome: row.outcome as OutcomeValue,
    final: (row.final as number) === 1,
    checkedAt: row.checked_at as string,
    priceAtVerdict: row.price_at_verdict as number | null,
    priceAtCheck: row.price_at_check as number | null,
    reserveAtVerdict: row.reserve_at_verdict as number | null,
    reserveAtCheck: row.reserve_at_check as number | null,
    leadTimeMinutes: row.lead_time_minutes as number | null,
    evidence: JSON.parse(row.evidence_json as string),
    notes: row.notes as string,
  };
}

/** Earliest PASS decision per mint — the verdict whose +24h outcome is tracked. */
export function listEverPass(): Array<{ mint: string; decisionId: number; cycleId: string; decidedAt: string; score: number | null; poolAddress: string | null }> {
  const rows = openDb()
    .prepare("SELECT id, cycle_id, mint, pool_address, score, decided_at FROM decisions WHERE verdict = 'PASS' ORDER BY decided_at ASC, id ASC")
    .all() as Array<Record<string, unknown>>;
  const seen = new Set<string>();
  const out: Array<{ mint: string; decisionId: number; cycleId: string; decidedAt: string; score: number | null; poolAddress: string | null }> = [];
  for (const r of rows) {
    const mint = r.mint as string;
    if (seen.has(mint)) continue;
    seen.add(mint);
    out.push({
      mint,
      decisionId: r.id as number,
      cycleId: r.cycle_id as string,
      decidedAt: r.decided_at as string,
      score: r.score as number | null,
      poolAddress: r.pool_address as string | null,
    });
  }
  return out;
}

/**
 * Idempotent upsert with transition guard: a final RUG is terminal (a
 * rugged token cannot un-rug) and a final RUN never regresses to
 * PENDING. PENDING and early (final=0) RUN rows may be updated — an
 * early RUN can still flip to RUG if the token rugs before +24h.
 * Returns "inserted" | "updated" | "kept" (guard refused the overwrite).
 */
export function saveOutcome(row: OutcomeRow): "inserted" | "updated" | "kept" {
  const prev = getOutcome(row.mint);
  if (prev) {
    if (prev.outcome === "RUG" && prev.final) return "kept";
    if (prev.final && prev.outcome === "RUN" && row.outcome !== "RUG") return "kept";
  }
  openDb()
    .prepare(
      `INSERT INTO outcomes (${OUTCOME_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(mint) DO UPDATE SET decision_id=excluded.decision_id, cycle_id=excluded.cycle_id,
         decided_at=excluded.decided_at, due_at=excluded.due_at, outcome=excluded.outcome,
         final=excluded.final, checked_at=excluded.checked_at,
         price_at_verdict=excluded.price_at_verdict, price_at_check=excluded.price_at_check,
         reserve_at_verdict=excluded.reserve_at_verdict, reserve_at_check=excluded.reserve_at_check,
         lead_time_minutes=excluded.lead_time_minutes, evidence_json=excluded.evidence_json,
         notes=excluded.notes`,
    )
    .run(
      row.mint, row.decisionId, row.cycleId, row.decidedAt, row.dueAt, row.outcome, row.final ? 1 : 0,
      row.checkedAt, row.priceAtVerdict, row.priceAtCheck, row.reserveAtVerdict, row.reserveAtCheck,
      row.leadTimeMinutes, JSON.stringify(row.evidence), row.notes,
    );
  return prev ? "updated" : "inserted";
}

export function getOutcome(mint: string): OutcomeRow | null {
  const row = openDb().prepare(`SELECT ${OUTCOME_COLS} FROM outcomes WHERE mint = ?`).get(mint) as Record<string, unknown> | undefined;
  return row ? outcomeRowFromDb(row) : null;
}

export function listOutcomes(): OutcomeRow[] {
  const rows = openDb().prepare(`SELECT ${OUTCOME_COLS} FROM outcomes ORDER BY decided_at ASC`).all() as Array<Record<string, unknown>>;
  return rows.map(outcomeRowFromDb);
}

/** First NON-PASS decision for a mint after a given timestamp (G19: was a PASS later superseded by a FAIL/NEEDS_REVIEW?). */
export function firstDecisionAfter(mint: string, after: string): { verdict: string; score: number | null; decidedAt: string } | null {
  const row = openDb()
    .prepare("SELECT verdict, score, decided_at FROM decisions WHERE mint = ? AND verdict != 'PASS' AND decided_at > ? ORDER BY decided_at ASC, id ASC LIMIT 1")
    .get(mint, after) as { verdict: string; score: number | null; decided_at: string } | undefined;
  if (!row) return null;
  return { verdict: row.verdict, score: row.score, decidedAt: row.decided_at };
}

/** Verdict counts over the live tokens table — outcome tracking must never move these. */
export function verdictCounts(): Record<string, number> {
  const rows = openDb().prepare("SELECT verdict, COUNT(*) AS c FROM tokens GROUP BY verdict").all() as Array<{ verdict: string; c: number }>;
  const out: Record<string, number> = {};
  for (const r of rows) out[r.verdict] = r.c;
  return out;
}
