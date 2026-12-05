// RugScout daily Pages snapshot (G10) — static HTML from the live SQLite DB.
// Reads ONLY from the DB (never calls CoinGecko, never touches .env values,
// never fetches anything at runtime). The output is a single self-contained
// file with zero JavaScript and zero network calls, so it is safe to serve
// from GitHub Pages: no key can leak through it because no secret is ever
// read into the page. Regenerate daily: `npm run snapshot`.
// Output path is public/index.html — the SAME file GitHub Pages already
// serves for https://jr11ikhsan.github.io/rugscout/ (the frozen demo
// snapshot it replaces). See BUILD-LOG.md (G10) for the refresh procedure.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as db from "./db.js";

const OUT_PATH = join(process.cwd(), "public", "index.html");
const REPO_URL = "https://github.com/jr11ikhsan/rugscout";
const PAGES_URL = "https://jr11ikhsan.github.io/rugscout/";

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (abs >= 1) return `$${v.toFixed(2)}`;
  if (abs >= 0.0001) return `$${v.toFixed(4)}`;
  return `$${v.toExponential(2)}`;
}

function fmtPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  return fmtUsd(v);
}

function pctChange(a: number | null | undefined, b: number | null | undefined): string {
  if (a === null || a === undefined || b === null || b === undefined || a === 0) return "";
  const pct = ((b - a) / a) * 100;
  return ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)`;
}

function fmtLead(min: number | null | undefined): string {
  if (min === null || min === undefined) return "n/a";
  const sign = min < 0 ? "−" : "";
  const abs = Math.abs(min);
  const h = Math.floor(abs / 60);
  const m = Math.round(abs % 60);
  return h > 0 ? `${sign}${h}h ${m}m` : `${sign}${m}m`;
}

/** "2026-12-05 11:04 WIB" from a UTC Date — WIB is UTC+7, no DST. */
function fmtWib(d: Date): string {
  const wib = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${wib.getUTCDate()} ${months[wib.getUTCMonth()]} ${wib.getUTCFullYear()} ${pad(wib.getUTCHours())}:${pad(wib.getUTCMinutes())} WIB`;
}

function fmtUtc(d: Date): string {
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function verdictClass(v: string): string {
  return ["PASS", "FAIL", "CONFLICT", "NEEDS_REVIEW"].includes(v) ? v : "";
}

export interface SnapshotResult {
  path: string;
  generatedAt: string;
  cycles: number;
  tokens: number;
  decisions: number;
  passLive: number;
  fail: number;
  needsReview: number;
  conflicts: number;
  outcomes: number;
  outcomeCounts: Record<string, number>;
  bytes: number;
}

export function buildSnapshot(now = new Date()): { html: string; result: Omit<SnapshotResult, "path" | "bytes"> } {
  // One read pass; db.openDb() already sets busy_timeout=10s, and the
  // snapshot never writes, so a concurrent serve cycle cannot corrupt it.
  // Retry once on SQLITE_BUSY — the serve loop holds short write locks.
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return buildSnapshotOnce(now);
    } catch (err) {
      lastErr = err;
      const msg = (err as Error).message ?? "";
      if (!/database is locked|SQLITE_BUSY/i.test(msg) || attempt === 2) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  }
  throw lastErr;
}

function buildSnapshotOnce(now: Date): { html: string; result: Omit<SnapshotResult, "path" | "bytes"> } {
  const d = db.openDb();
  const watchlist = db.listWatchlist();
  const counts = db.verdictCounts();
  const cycles = d.prepare("SELECT COUNT(*) AS c FROM cycles").get() as { c: number };
  const decisions = d.prepare("SELECT COUNT(*) AS c FROM decisions").get() as { c: number };
  const quota = db.quotaSummary();
  const firstCycle = db.firstCycleAt();
  const latestCycle = db.listCycles(1)[0] as Record<string, unknown> | undefined;
  const outcomes = db.listOutcomes();
  const everPass = db.listEverPass();
  const passByMint = new Map(everPass.map((p) => [p.mint, p]));
  const outcomeByMint = new Map(outcomes.map((o) => [o.mint, o]));
  const tokenByMint = new Map(watchlist.map((t) => [t.mint, t]));
  const latestDecisions = db.listDecisions(20);
  const latestBriefRow = d
    .prepare("SELECT date, markdown FROM briefs ORDER BY date DESC LIMIT 1")
    .get() as { date: string; markdown: string } | undefined;

  const passLive = counts.PASS ?? 0;
  const fail = counts.FAIL ?? 0;
  const needsReview = counts.NEEDS_REVIEW ?? 0;
  const conflicts = counts.CONFLICT ?? 0;
  const outcomeCounts: Record<string, number> = {};
  for (const o of outcomes) outcomeCounts[o.outcome] = (outcomeCounts[o.outcome] ?? 0) + 1;

  const outcomeCell = (mint: string): string => {
    const o = outcomeByMint.get(mint);
    if (!o) return '<span class="meta">—</span>';
    const lead = o.leadTimeMinutes !== null ? ` · lead ${fmtLead(o.leadTimeMinutes)}` : "";
    const early = o.final ? "" : " (early)";
    return `<span class="pill ${o.outcome}">${o.outcome}</span>${early}${lead}`;
  };

  const liqCell = (t: (typeof watchlist)[number]): string => {
    if (!t.liquidity) return '<span class="meta">not measured</span>';
    return `<b>${esc(t.liquidity.level)}</b>`;
  };

  // Watchlist: PASS first (the tokens that matter), then CONFLICT,
  // NEEDS_REVIEW, then FAIL — each newest-assessed first.
  const rank: Record<string, number> = { PASS: 0, CONFLICT: 1, NEEDS_REVIEW: 2, FAIL: 3 };
  const sorted = [...watchlist].sort(
    (a, b) => (rank[a.verdict] ?? 9) - (rank[b.verdict] ?? 9) || b.assessed_at.localeCompare(a.assessed_at),
  );
  const watchRows = sorted
    .map((t) => {
      const gt = t.gt_score === null ? "n/a" : t.gt_score.toFixed(1);
      const score = t.score === null ? "no score" : `${t.score}/100`;
      return `<tr><td><b>${esc(t.name ?? "Unnamed token")}</b><br><span class="meta">${esc(t.symbol ?? "?")} · <code>${esc(t.mint.slice(0, 8))}…</code></span></td><td><span class="pill ${verdictClass(t.verdict)}">${esc(t.verdict)}</span></td><td>${score}</td><td>${gt}</td><td>${liqCell(t)}</td><td>${outcomeCell(t.mint)}</td><td class="meta">${esc(t.assessed_at.replace("T", " ").slice(0, 19))}Z</td></tr>`;
    })
    .join("\n");

  // Verdict vs reality, 24h later — same table as README §"Outcome tracking (+24h)",
  // rendered from the same `outcomes` rows (never hand-copied numbers).
  const verdictRows =
    outcomes.length === 0
      ? `<p><i>Belum ada outcome — no mint has ever PASSed yet, so there is nothing to check 24h later. This section fills itself the day the first PASS verdict ages a day.</i></p>`
      : `<table><thead><tr><th>Token</th><th>PASS verdict (score, decided)</th><th>Outcome</th><th>Price verdict → check</th><th>Reserve verdict → check</th><th>Lead time / evidence</th></tr></thead><tbody>${outcomes
          .map((o) => {
            const p = passByMint.get(o.mint);
            const t = tokenByMint.get(o.mint);
            const name = esc(t?.name ?? t?.symbol ?? o.mint.slice(0, 8));
            const dex = esc((o.evidence as Record<string, unknown>).dex as string ?? "");
            const price = `${fmtPrice(o.priceAtVerdict)} → ${fmtPrice(o.priceAtCheck)}${pctChange(o.priceAtVerdict, o.priceAtCheck)}`;
            const reserve = `${fmtUsd(o.reserveAtVerdict)} → ${fmtUsd(o.reserveAtCheck)}`;
            const outcomeLabel = o.final ? o.outcome : `${o.outcome} (early — due ${esc(o.dueAt.replace("T", " ").slice(0, 19))}Z)`;
            const lead = o.leadTimeMinutes !== null ? `<b>${fmtLead(o.leadTimeMinutes)}</b> (${o.leadTimeMinutes} min)` : "n/a";
            return `<tr><td><b>${name}</b> <code>${esc(o.mint.slice(0, 8))}…</code>${dex ? `<br><span class="meta">${dex}</span>` : ""}</td><td>PASS ${p?.score ?? "?"}, ${esc((p?.decidedAt ?? o.decidedAt).replace("T", " ").slice(0, 19))}Z</td><td><span class="pill ${o.outcome}">${outcomeLabel}</span></td><td>${price}</td><td>${reserve}</td><td>${lead}<br><span class="meta">${esc(o.notes)}</span></td></tr>`;
          })
          .join("\n")}</tbody></table>`;

  const decisionRows = latestDecisions
    .map((dd) => {
      const reasons = JSON.parse((dd.reasons_json as string) || "[]") as string[];
      return `<div class="card"><b><code>${esc((dd.mint as string).slice(0, 12))}…</code></b> <span class="pill ${verdictClass(dd.verdict as string)}">${esc(dd.verdict as string)}</span> ${(dd.score as number | null) === null ? "" : `${dd.score}/100`} <span class="meta">· cycle ${esc(dd.cycle_id as string)} · ${esc((dd.decided_at as string).replace("T", " ").slice(0, 19))}Z</span><ul class="reasons">${reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></div>`;
    })
    .join("\n");

  const briefHtml = latestBriefRow
    ? `<p class="meta">Latest daily brief — ${esc(latestBriefRow.date)} (generated by the agent from the decision log; the full brief history lives in <code>data/briefs/</code>).</p><pre>${esc(latestBriefRow.markdown)}</pre>`
    : "<p><i>No daily brief stored yet.</i></p>";

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RugScout — autonomous Solana new-pool scout (daily snapshot)</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 1080px; margin: 0 auto; padding: 24px 16px 64px; line-height: 1.5; }
  h1 { margin: 0; font-size: 1.8rem; } h1 span { color: #d97706; }
  .sub { color: #666; margin: 4px 0 0; }
  .banner { border: 2px solid #d97706; background: #fffbeb; border-radius: 12px; padding: 12px 16px; margin: 20px 0; }
  .banner b { color: #92400e; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin: 20px 0; }
  .stat { border: 1px solid #ddd; border-radius: 12px; padding: 12px 14px; }
  .stat b { font-size: 1.6rem; display: block; }
  .stat span { color: #666; font-size: .85rem; }
  .pill { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: .8rem; font-weight: 600; }
  .PASS, .RUN { background: #dcfce7; color: #166534; } .FAIL, .RUG { background: #fee2e2; color: #991b1b; }
  .CONFLICT { background: #fef3c7; color: #92400e; } .NEEDS_REVIEW, .PENDING { background: #e0e7ff; color: #3730a3; }
  .UNKNOWN { background: #f3f4f6; color: #666; }
  .card { border: 1px solid #ddd; border-radius: 12px; padding: 14px 16px; margin: 12px 0; }
  .meta { font-size: .82rem; color: #666; }
  .reasons { margin: 8px 0 0; padding-left: 18px; font-size: .92rem; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: .9rem; }
  th, td { border-bottom: 1px solid #ddd; padding: 6px 8px; text-align: left; vertical-align: top; }
  th { font-size: .82rem; color: #666; }
  td code, .card code { font-size: .78rem; word-break: break-all; }
  pre { background: #111; color: #eee; padding: 14px; border-radius: 10px; overflow-x: auto; font-size: .85rem; white-space: pre-wrap; }
  footer { margin-top: 32px; font-size: .85rem; color: #666; border-top: 1px solid #ddd; padding-top: 12px; }
  @media (prefers-color-scheme: dark) { .banner { background: #451a03; } .banner b { color: #fcd34d; } }
</style>
</head>
<body>
<header>
  <div>
    <h1>Rug<span>Scout</span></h1>
    <p class="sub">Autonomous scout of new Solana pools — CoinGecko data + Solana RPC cross-check, risk scores with per-field provenance, daily brief. No funds ever move.</p>
  </div>
</header>

<div class="banner"><b>Snapshot harian — angka bergerak, regenerate tiap hari.</b><br>
Generated <b>${esc(fmtWib(now))}</b> (${esc(fmtUtc(now))}) from the live decision log. This page is a static snapshot: the numbers below are frozen at generation time and are replaced by a fresh snapshot every day. The live agent keeps running on its own schedule; nothing on this page fetches live data or calls any API.</div>

<h2>Live numbers</h2>
<div class="grid">
  <div class="stat"><b>${cycles.c}</b><span>scout cycles (first ${firstCycle ? esc(firstCycle.replace("T", " ").slice(0, 19)) + "Z" : "—"})</span></div>
  <div class="stat"><b>${watchlist.length}</b><span>tokens assessed (all time)</span></div>
  <div class="stat"><b>${decisions.c}</b><span>decisions logged</span></div>
  <div class="stat"><b>${passLive}</b><span>PASS live</span></div>
  <div class="stat"><b>${fail}</b><span>FAIL</span></div>
  <div class="stat"><b>${needsReview}</b><span>NEEDS_REVIEW</span></div>
  <div class="stat"><b>${conflicts}</b><span>source conflicts (no score)</span></div>
  <div class="stat"><b>${quota.totalCalls}</b><span>CoinGecko calls logged (${quota.totalCredits} credits)</span></div>
</div>
<p class="meta">Latest cycle: ${latestCycle ? `<code>${esc(latestCycle.cycle_id as string)}</code> started ${esc((latestCycle.started_at as string).replace("T", " ").slice(0, 19))}Z — discovered ${latestCycle.discovered}, candidates ${latestCycle.candidates}, PASS ${latestCycle.passed}, FAIL ${latestCycle.failed}, NEEDS_REVIEW ${latestCycle.needs_review}` : "none yet"}.</p>

<h2>Outcome tracking (+24h) — verdict vs reality</h2>
<p>A PASS verdict is a prediction. <code>npm run outcome</code> measures what actually happened to it 24 hours later: <b>RUN</b> = token still alive/trading at +24h; <b>RUG</b> = price −80% or liquidity −70% within 24h, no other live pool ≥ $1,000 (terminal — a rugged token cannot un-rug); <b>PENDING</b> = +24h not yet reached, no terminal signal; <b>UNKNOWN</b> = not enough data, reason recorded, never invented. Lead time = first rug-signal time minus verdict time — it may be <b>negative</b> (the rug happened <i>before</i> the verdict was issued; recorded as-is, never hidden). ${outcomes.length} mint${outcomes.length === 1 ? "" : "s"} ever PASSed — RUN ${outcomeCounts.RUN ?? 0} · RUG ${outcomeCounts.RUG ?? 0} · PENDING ${outcomeCounts.PENDING ?? 0} · UNKNOWN ${outcomeCounts.UNKNOWN ?? 0}. N=${outcomes.length} is far too small for percentages (N &lt; 30 → counts only, no rate claimed).</p>
${verdictRows}

<h2>Watchlist — latest verdict per mint (${watchlist.length})</h2>
<p class="meta">PASS first, then conflicts, then NEEDS_REVIEW, then FAIL; newest-assessed first within each group. Outcome column joins the +24h outcome table by mint (blank "—" = this mint never PASSed, so no outcome exists for it). Liquidity level is the G4 reading (PASS tokens only; "not measured" otherwise).</p>
<table>
<thead><tr><th>Token</th><th>Verdict</th><th>Score</th><th>GT</th><th>Liquidity (G4)</th><th>Outcome (+24h)</th><th>Assessed</th></tr></thead>
<tbody>
${watchRows}
</tbody>
</table>

<h2>Latest decisions (${latestDecisions.length} shown)</h2>
${decisionRows || "<p><i>No decisions yet.</i></p>"}

<h2>Latest daily brief</h2>
${briefHtml}

<h2>Methodology (short)</h2>
<p><b>PASS</b> = GT Score ≥ 50, not a honeypot, mint authority revoked on-chain, top-10 holders (excl. pool accounts) ≤ 50%. <b>FAIL</b> = honeypot, live mint authority, GT Score below threshold, or top-10 concentration above the cap — permanent per mint, never re-assessed (except a PASS that later drains: a PASS token whose only pool lost ≥50% of peak liquidity in 24h flips to FAIL on measured evidence, G4). <b>CONFLICT</b> = CoinGecko and Solana RPC disagree on an authority — no final score, both values shown. <b>"unknown" means unknown</b> — never rounded to "safe". Prices come from the deepest pool per token; trades are "≤300 last trades (24h)" per pool. Thresholds are calibrated on the tokens actually assessed (see README). Outcome definitions follow Gorustt's RUN/RUG/lead-time framing, adapted honestly — see README §"Outcome tracking (+24h)".</p>
<p>Data by CoinGecko API. Authorities, supply and holder concentration cross-checked on Solana RPC. Source: <a href="${REPO_URL}">${REPO_URL}</a> — clone it and run the live dashboard locally (<code>npm run serve</code>, <code>http://localhost:8787</code>) to see the agent work in real time.</p>

<footer>Snapshot generated ${esc(fmtWib(now))} (${esc(fmtUtc(now))}) · <a href="${PAGES_URL}">${PAGES_URL}</a> · <a href="${REPO_URL}">github.com/jr11ikhsan/rugscout</a><br>Data by CoinGecko API.</footer>
</body>
</html>
`;

  return {
    html,
    result: {
      generatedAt: now.toISOString(),
      cycles: cycles.c,
      tokens: watchlist.length,
      decisions: decisions.c,
      passLive,
      fail,
      needsReview,
      conflicts,
      outcomes: outcomes.length,
      outcomeCounts,
    },
  };
}

export function writeSnapshot(now = new Date()): SnapshotResult {
  const { html, result } = buildSnapshot(now);
  writeFileSync(OUT_PATH, html);
  return { ...result, path: OUT_PATH, bytes: Buffer.byteLength(html, "utf8") };
}
