// RugScout storage — SQLite via Node's built-in node:sqlite (no native deps).
// Tables: pools (seen), tokens (permanent per-mint verdict), decisions (audit log),
// calls_log (quota audit), briefs (daily briefs). Data dir is gitignored.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import type { Assessment } from "./score.js";
import type { CallRecord } from "./coingecko.js";

let db: DatabaseSync | null = null;

export function openDb(): DatabaseSync {
  if (db) return db;
  mkdirSync(config.dataDir, { recursive: true });
  db = new DatabaseSync(join(config.dataDir, "rugscout.sqlite"));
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
