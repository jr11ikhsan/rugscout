// RugScout daily brief — the agent's scheduled output.
// Built ONLY from the SQLite decision log + quota log: every number in the brief
// is traceable to a stored assessment, never invented. Written as Markdown
// (data/briefs/YYYY-MM-DD.md) and stored in the DB.
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import * as db from "./db.js";

export function buildBrief(date = new Date().toISOString().slice(0, 10)): { markdown: string; summary: Record<string, unknown> } {
  const watchlist = db.listWatchlist();
  const decisions = db.listDecisions(200);
  const quota = db.quotaSummary();
  const cycles = db.listCycles(10);

  const passed = watchlist.filter((t) => t.verdict === "PASS");
  const failed = watchlist.filter((t) => t.verdict === "FAIL");
  const conflicts = watchlist.filter((t) => t.verdict === "CONFLICT");
  const review = watchlist.filter((t) => t.verdict === "NEEDS_REVIEW");
  const liqMeasured = watchlist.filter((t) => t.liquidity !== null);
  const liqCounts = {
    clean: liqMeasured.filter((t) => t.liquidity!.level === "clean").length,
    watch: liqMeasured.filter((t) => t.liquidity!.level === "watch").length,
    danger: liqMeasured.filter((t) => t.liquidity!.level === "danger").length,
    migrated: liqMeasured.filter((t) => t.liquidity!.level === "migrated").length,
    unavailable: liqMeasured.filter((t) => t.liquidity!.level === "unavailable").length,
  };
  const liqWarnings = watchlist.filter(
    (t) => t.liquidity !== null && (t.liquidity.level === "watch" || t.liquidity.level === "danger" || t.liquidity.level === "migrated"),
  );

  const line = (t: (typeof watchlist)[number]): string => {
    const price = t.price_usd ? `$${t.price_usd}` : "price unknown";
    const score = t.score === null ? "no score" : `${t.score}/100`;
    return `- **${t.symbol ?? "?"}** (\`${t.mint.slice(0, 8)}…\`) — ${t.verdict} ${score}, ${price}, GT ${t.gt_score?.toFixed(1) ?? "n/a"}, honeypot: ${t.honeypot ?? "unknown"} — ${t.reasons[0] ?? ""}`;
  };

  const markdown = `# RugScout Daily Brief — ${date}

> Autonomous scout of new Solana pools. Every figure below comes from the stored decision log — no invented numbers. Data by CoinGecko API; authorities, supply and holder concentration cross-checked on Solana RPC.

## Summary

- Tokens assessed (all time): **${watchlist.length}** — PASS ${passed.length} · FAIL ${failed.length} · CONFLICT ${conflicts.length} · NEEDS_REVIEW ${review.length}
- Liquidity events (24h, PASS tokens only): ${liqMeasured.length} measured — clean ${liqCounts.clean} · watch ${liqCounts.watch} · danger ${liqCounts.danger} · migrated ${liqCounts.migrated} · unavailable ${liqCounts.unavailable} (endpoint covers PumpSwap + Meteora DAMM v2 only)
- Decisions logged: ${decisions.length} (latest ${Math.min(decisions.length, 200)} shown in dashboard)
- CoinGecko calls logged: ${quota.totalCalls} (${quota.totalCredits} credits; 0 in keyless GeckoTerminal mode)
- Cycles run: ${cycles.length} (latest ${cycles[0]?.started_at ?? "none yet"})

## ✅ Passed watchlist (${passed.length})

${passed.length ? passed.map(line).join("\n") : "_None yet._"}

## ⚠️ Liquidity warnings (${liqWarnings.length})

${liqWarnings.length ? liqWarnings.map((t) => `- **${t.symbol ?? "?"}** (\`${t.mint.slice(0, 8)}…\`) — ${t.verdict} ${t.score === null ? "no score" : `${t.score}/100`} — **${t.liquidity!.level}**: ${t.liquidity!.text}`).join("\n") : "_None — no PASS token has a watch/danger/migrated liquidity reading._"}

## ❌ Failed (${failed.length})

${failed.length ? failed.map(line).join("\n") : "_None yet._"}

## ⚠️ Source conflicts — no final score (${conflicts.length})

${conflicts.length ? conflicts.map(line).join("\n") : "_None — CoinGecko and Solana RPC agree on every assessed token._"}

## 🔍 Needs manual review (${review.length})

${review.length ? review.map(line).join("\n") : "_None._"}

## How to read this brief

- **PASS** = GT Score ≥ ${config.minGtScore}, not a honeypot, mint authority revoked on-chain, top-10 holders (excl. pool accounts) ≤ ${(config.maxTop10ShareBps / 100).toFixed(0)}%.
- **FAIL** = honeypot, live mint authority, GT Score below threshold, or top-10 concentration above the cap. FAIL verdicts are permanent per mint and are never re-assessed.
- **FAIL (liquidity)** = a PASS token whose only pool lost ≥50% of its recent peak liquidity in 24h with no other live pool — the verdict flips on measured evidence (the remove events, the fresh reserve, and a migration check), and the flip is logged in the decision log. A drain with another live pool ≥ $1,000 reads as "migrated", not a rug — the verdict stands.
- **CONFLICT** = CoinGecko and Solana RPC disagree on an authority. No final score is given; both values are shown in the dashboard.
- **"unknown"** means unknown — honeypot status "unknown" is never rounded to "safe".
- Prices are from the deepest pool per token, not an aggregate of all pools. Trades are "≤300 last trades (24h)" per pool.

_Data by CoinGecko API · Authorities/supply/holders verified via Solana RPC (${config.solanaRpcUrl}) · Mode: ${cycles[0]?.mode ?? "n/a"}_
`;

  const summary = {
    date,
    assessed: watchlist.length,
    passed: passed.length,
    failed: failed.length,
    conflicts: conflicts.length,
    needsReview: review.length,
    liquidity: { measured: liqMeasured.length, ...liqCounts },
    calls: quota.totalCalls,
    credits: quota.totalCredits,
  };
  return { markdown, summary };
}

export function writeBrief(date = new Date().toISOString().slice(0, 10)): { markdown: string; summary: Record<string, unknown>; path: string } {
  const { markdown, summary } = buildBrief(date);
  db.saveBrief(date, markdown, summary);
  const dir = join(config.dataDir, "briefs");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${date}.md`);
  writeFileSync(path, markdown);
  return { markdown, summary, path };
}
