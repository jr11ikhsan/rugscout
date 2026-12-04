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
import type { TokenInfoAttrs } from "./coingecko.js";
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
  };
  assessedAt: string;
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

export function assess(mint: string, info: TokenInfoAttrs, rpc: RpcMintCheck, topHolders?: TopHoldersInput | null): Assessment {
  const reasons: string[] = [];
  const assessedAt = new Date().toISOString();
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
  score = Math.max(0, Math.min(100, Math.round(score)));

  if (fail) {
    return { mint, verdict: "FAIL", score, reasons, signals, assessedAt };
  }
  reasons.unshift(`PASS — score ${score}/100: GT Score ${info.gt_score?.toFixed(1) ?? "n/a"}, mint+freeze authorities revoked on-chain, honeypot ${info.is_honeypot}.`);
  return { mint, verdict: "PASS", score, reasons, signals, assessedAt };
}
