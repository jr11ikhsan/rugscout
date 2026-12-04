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
    gtVerified: boolean | null;
    graduated: boolean | null;
    developerHoldingPct: string | null;
  };
  assessedAt: string;
}

const fmtBps = (bps: number): string => `${(bps / 100).toFixed(1)}%`;

export function assess(mint: string, info: TokenInfoAttrs, rpc: RpcMintCheck): Assessment {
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

  // 2) Hard fails. Concentration uses RPC top-10 when available; when the
  // public RPC throttles getTokenLargestAccounts, fall back to CoinGecko's
  // holders.distribution_percentage (Beta, labelled as such) — never fail
  // the whole assessment over one throttled method.
  let fail = false;
  const cgTop10 = info.holders?.distribution_percentage?.top_10 ?? null;
  const cgTop10Bps = cgTop10 !== null && cgTop10 !== "" && Number.isFinite(Number(cgTop10))
    ? Math.round(Number(cgTop10) * 100)
    : null;
  const top10Bps = rpc.top10ShareBps ?? cgTop10Bps;
  const concentrationSource =
    rpc.top10ShareBps !== null ? "Solana RPC (excl. pool accounts)" : cgTop10Bps !== null ? "CoinGecko token/info distribution (Beta)" : "unknown";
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
