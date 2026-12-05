# RugScout 🐕

**Autonomous scout of new Solana pools** — it watches new pools, checks every candidate twice (CoinGecko data + Solana RPC directly), scores risk with a reasoned pass/fail verdict, writes a due-diligence memo where every number links to its data source, and posts a daily brief — with no operator, and **without ever moving funds** (research / monitoring / reporting only).

Built for the **CoinGecko × Superteam Long Tail hackathon, Track AI Agents** (1–15 Dec 2026). Built from 1 Dec 2026 onwards, as a new project.

> **Data by CoinGecko API** — attribution appears on every screen that shows data.

## What makes it an agent, not a dashboard

- **Acts on its own:** a scheduler polls for new pools, assesses candidates, writes verdicts to a decision log and publishes a daily brief — no operator, no chat prompt.
- **Grounded in data:** every displayed value carries per-field provenance (`source` endpoint + `fetched_at` + mint/pool address). No invented numbers.
- **Two independent sources:** CoinGecko says the mint authority is revoked? The agent checks Solana RPC itself. If the two disagree, the token gets **no final score** — the conflict is shown as-is with a ⚠️ flag.
- **"Unknown" stays unknown:** `is_honeypot: "unknown"` is displayed as unknown, never rounded to "safe".
- **Permanent verdicts:** a token failed for honeypot / live mint authority is never re-assessed (verdict stored per mint with `assessed_at`) — so the demo story is accountable ("of 120 new pools, 8 passed, here is why each one failed").

## How this differs from the Builder Kit recipe

The Long Tail Builder Kit ships a **24/7 market agent** recipe (Q&A over a wallet + a cited brief, with its own hourly runner). RugScout is **not** a reskin of it — it does five things the recipe does not do in any form:

| | Builder Kit recipe | RugScout |
|---|---|---|
| Discovery | Answers questions about a wallet you name | Finds **new pools itself** (Megafilter / `new_pools`) — nobody names a token |
| Judgement | Presents data + citations | **Scores risk and issues a reasoned verdict** (PASS / FAIL / CONFLICT / NEEDS_REVIEW) with a 0–100 score and per-reason deductions |
| Second source | CoinGecko only | **Cross-checks every authority, supply and concentration figure against Solana RPC directly** — a disagreement means NO final score, shown as a conflict |
| Memory | Each run starts fresh (the recipe itself suggests state as an extension) | **SQLite decision log + permanent per-mint verdicts** — a failed token is never re-assessed, and the daily brief is built from the log |
| Data it can read | Wallet balances, prices, news, insights, trending, PnL (10 tools) | **New-pool screening, token security (GT Score, honeypot, mint/freeze authority), holder concentration, pool OHLCV + trades** — endpoints the recipe never touches (`megafilter`, `new_pools`, `tokens/{address}/info`, `top_holders`) |

## Why Solana — in one sentence

Only Solana's own RPC can prove a mint authority is really revoked or a supply figure is real — that is not data you can fake in a spreadsheet, and it is the whole reason the agent's verdicts are worth anything.

## Verify autonomy + grounding in 2 minutes (for judges)

0. **No install? Open the daily snapshot: https://jr11ikhsan.github.io/rugscout/** — a static page regenerated from the live decision log every day (`npm run snapshot`, see below). It shows the live counts, the full watchlist with the G4 liquidity level and the G19 +24h outcome per mint, the latest decisions and the latest daily brief. It is a snapshot, not a live dashboard: the numbers are frozen at generation time (timestamp on the page, WIB + UTC) and replaced daily. The live agent keeps running; to see it work in real time, run it locally (step 1).
1. `npm run serve` — the dashboard loads immediately; the first scout cycle starts 5 seconds later **on its own** and repeats every 5 minutes. Open the **"How it runs itself"** panel: it shows every recent cycle (started, discovered, candidates, PASS/FAIL), the time the agent has been running, and when the next cycle runs. Nobody pressed a button for those cycles.
2. Pick any token card: every number carries its source endpoint + `fetched_at`. Open **Signals (CoinGecko vs Solana RPC)** — the two sources are shown side by side; when they disagree the token has **no score**.
3. Open the **Decision log** tab: every verdict, its cycle id, timestamp and reasons. Open the **Daily brief** tab: the brief is generated from that log only — no invented numbers.
4. Check the quota: `GET /api/status` shows every CoinGecko call logged (endpoint, status, ms, credits). The server never calls CoinGecko when you load a page — the scheduler is the only writer.

## Quick start

```bash
git clone https://github.com/jr11ikhsan/rugscout.git
cd rugscout
npm install
cp .env.example .env   # no key needed for Milestone 0 — runs keyless
npm run build
npm run serve          # dashboard at http://localhost:8787 + scheduler
```

One-off commands:

```bash
npm run scout    # run a single autonomous cycle, then write today's brief
npm run brief    # (re)write today's daily brief from the decision log
npm run refresh  # refresh watchlist prices (1 credit per ≤100 tokens)
npm run probe    # one-shot check: Megafilter + Top Holders availability
                 # (needs a key in .env; prints only HTTP status, never the key)
```

Requirements: **Node.js 22.5+** (uses built-in `node:sqlite`, no native add-ons). No paid service is used anywhere.

## How CoinGecko API is used

All CoinGecko calls go through one module, `src/coingecko.ts` — the assessing agent never calls the API directly, so no runaway calls can burn credits.

| Pipeline step | Endpoint | Notes |
|---|---|---|
| [1] Discovery (Demo/keyless) | `GET /networks/solana/new_pools` | Raw newest-pool feed; filtered client-side (reserve ≥ $1,000, quote SOL/USDC, poll ≥ 5 min in Demo — 60s polling would burn the 10k/month Demo quota 4× over) |
| [1] Discovery (Analyst) | `GET /onchain/pools/megafilter` | Server-side mass screening; **Analyst-only**, behind feature flag `HAS_MEGAFILTER`. **Status M2 (4 Dec 2026): VERIFIED LIVE 200 in pro mode** (cycles 6d67c8e7 + 73fa0337; probe `npm run probe` → `megafilter: HTTP 200 — available`). **Parameter names corrected to the documented ones** (`pool_created_hour_max`, `reserve_in_usd_min`, `h24_volume_usd_min` — the M1 code used undocumented names `pool_age_max` / `reserve_usd_min` / `volume_24h_usd_min`). **Measured `checks` lesson (4 Dec 2026, live, agent params):** `checks=no_honeypot,good_gt_score` returns only 3 pools (vs 20 without checks) — and `good_gt_score` (GT ≥ 75) would exclude the very tokens that pass (Lucy GT 61.0, Seter GT 57.9) — so no `checks` param is sent by default; the honeypot screen runs per token via token/info instead. (`checks=no_honeypot` alone returned 20 pools in a re-test minutes later, so no stable 'unsupported' claim is made for it; the live cycles' first call with the combined checks returned <5 pools, which is why each pro cycle retried once without checks.) If a filtered call returns <5 pools the cycle retries once without `checks`. Relationships (`base_token`/`quote_token`/`dex`) are parsed from the envelope and pools without them are skipped, never invented; verified against a sample official-shaped envelope (5/5 checks). |
| [3] Detail batch | `GET /networks/solana/tokens/multi/{addresses}` | Many tokens in **1 credit** (1 request = 1 credit, any payload size) |
| [3] Security centre | `GET /networks/solana/tokens/{address}/info` | GT Score + `gt_score_details`, `mint_authority` / `freeze_authority` (strings `"yes"`/`"no"`, not booleans), `is_honeypot` (`"yes"`/`"no"`/`"unknown"`), holder distribution (Beta), `gt_verified`, launchpad graduation |
| [4] Concentration (Analyst) | `GET /networks/solana/tokens/{address}/top_holders` (`holders=40`, Solana max) | Top holders with addresses. **Status M1 (4 Dec 2026): wired into the pipeline — fetched only for candidates that would otherwise PASS** (holder data can only downgrade a verdict, never rescue one, so calling it for already-failed tokens would burn credits for zero decision value); stored in SQLite with provenance (`source` + `fetched_at`); shown on the token card and in `/api/token`; top-10 (excl. pool accounts) above the 50% cap → FAIL, material disagreement vs Solana RPC (>20pp) → CONFLICT with no final score. **Status M2 (4 Dec 2026): VERIFIED LIVE 200 in pro mode** — probe `npm run probe` → `top_holders: HTTP 200 — available`; pipeline called it live for the first otherwise-PASS candidate (Seter, cycle 73fa0337, 200, 1 credit, 745 ms). The live list for that minutes-old token was empty (`holders: []`), recorded honestly as unknown concentration (top10 null, holder_count 0) — and the parser fix that made this work: the live envelope is a single resource `data: { attributes: { holders: [...] } }`, not an array (M1 assumed an array and threw). When the flag is off, the Demo path (RPC + `token/info` distribution) runs unchanged. |
| [5] Context (on demand) | `GET /networks/solana/pools/{address}/ohlcv/{timeframe}` + `…/trades` | Pool OHLCV is the **only** OHLCV in Demo (token OHLCV is Pro-only); trades are "≤300 last trades (24h)" — never claimed as "all trades" |
| [6] Watchlist refresh | `GET /simple/networks/solana/token_price/{addresses}` | ≤100 tokens in 1 credit |
| [7] Liquidity events (G4, Analyst) | `GET /networks/solana/pools/{address}/liquidity_events` (+ `GET /networks/solana/pools/{address}` for the current reserve, `GET /networks/solana/tokens/{address}/pools` as the migration guard) | **Analyst-only**, PASS tokens only. Add/remove events in the last 24h; the drain share is removed ÷ (current reserve + removed) — the discovery-time reserve is never the denominator (it goes stale within minutes; Lucy read 126% against it). **Coverage limit (honest): the endpoint tracks PumpSwap + Meteora DAMM v2 only** — 92/489 pools (19%) in our live feed; the pump-fun bonding curve (73% of the feed) is not covered, so a 400 from this endpoint means "unavailable", never "safe". On a drain ≥ 50% of peak with no other live pool for the token, the verdict flips PASS → FAIL (measured, with tx + sender + reserves in the decision log); on a drain with another live pool ≥ $1,000 the level is `migrated`, the verdict stands, −5. Backfill for existing PASS tokens: `npm run liquidity-watch`. |
| [8] Outcome tracking (G19) | `GET /networks/solana/tokens/{address}/pools` + `GET /networks/solana/pools/{address}` + `GET /networks/solana/pools/{address}/ohlcv/{timeframe}` (hour + minute) + `GET /networks/solana/pools/{address}/trades` | Read-only on scores/verdicts — measures what happened to each ever-PASS verdict 24h later (RUN/RUG/PENDING/UNKNOWN, lead time, evidence). ~4 calls per token; final rows are not re-fetched. Run: `npm run outcome`. See [Outcome tracking (+24h)](#outcome-tracking-24h). |

**Modes** (`COINGECKO_ENV` in `.env`):
- `keyless` (default) — public GeckoTerminal API, no key, same onchain endpoints. This is how Milestone 0 runs.
- `demo` — `https://api.coingecko.com/api/v3` + `x-cg-demo-api-key`.
- `pro` — `https://pro-api.coingecko.com/api/v3` + `x-cg-pro-api-key` (hackathon Analyst key, free until 31 Dec 2026).

Megafilter and Top Holders stay **off** unless the mode is `pro` or the flag is explicitly set to `true` — and only after a live 200 proves the endpoint works (see `docs/KEY-ARRIVAL.md` for the exact steps when the key arrives). The product keeps a working Demo path so it does not die when the Analyst key expires on 31 Dec 2026. **Status 4 Dec 2026 (M2): VERIFIED LIVE** — Analyst key arrived 23:27 WIB; probe `npm run probe` → Megafilter HTTP 200 + Top Holders HTTP 200, exit 0; 4 pro cycles ran (69 credits); first live PASS from the feed (Seter 33/100, GT 57.9). `npm run probe` checks both endpoints in one shot once a key is configured (prints only HTTP status, never the key).

Every call is logged (`calls_log` table: endpoint, status, ms, credits) and the client respects `429` + `Retry-After` with exponential backoff (circuit breaker: interval ×2, max ×8).

## How Solana is used

All Solana access goes through one module, `src/solana.ts` — a single `Connection` (`SOLANA_RPC_URL`, default `https://api.mainnet-beta.solana.com`), **read-only**, no wallet, no signing, no transactions.

| Check | RPC method | What it proves |
|---|---|---|
| Mint/freeze authority + decimals | `getParsedAccountInfo(mint)` (`getAccountInfo`, jsonParsed) | `mintAuthority: null` = supply cannot be inflated; `freezeAuthority: null` = no one can freeze holders |
| Total supply | `getTokenSupply(mint)` | `amount` (raw integer) + `uiAmountString` — **BigInt/strings, never JS floats** |
| Holder concentration | `getTokenLargestAccounts(mint)` + `getMultipleAccounts` (owner resolution, 1 batch call) | Top-10 share in basis points **after excluding pool / bonding-curve accounts** — otherwise a healthy token looks "90% held by 1 wallet" because its own pool holds it |

Traps handled: `getParsedAccountInfo` is a web3.js method name, not a raw JSON-RPC method (raw is `getAccountInfo`); Token-2022 `jsonParsed` can fail on unknown extensions — that is flagged **"unparsed, manual review"**, never read as "authority revoked"; `getTokenLargestAccounts` returns token accounts, not wallets.

**Scoring** (`src/score.ts`): start from GT Score; hard FAIL on honeypot, live mint authority, GT Score < 50, or top-10 (excl. pool) > 50%; deductions for live freeze authority (−25), honeypot unknown (−10), unverified metadata (−5), ungraduated launchpad (−10), developer holding > 10% (−10), elevated concentration (−10). **Source conflict → verdict CONFLICT, no score** — including a material (>20pp) disagreement between CoinGecko Top Holders and Solana RPC on the top-10 share. CoinGecko Top Holders (Analyst) is fetched only for would-be-PASS candidates and can also independently FAIL a token when its top-10 (excl. pool accounts) exceeds the cap.

**Momentum (G3)** — computed from the pool row the discovery call already returned (0 extra API calls): buyer share over h1+h6 unique traders (40%) + acceleration, last-hour volume vs the 24h hourly average (30%) + trend, h6 price change (30%). Bounded ±5 on the score (≥60: +5, ≤40: −5), never flips a verdict. **Honest limit:** a pool younger than 1h has identical numbers in every frame, so its momentum reads as lifetime buyer share and accel is 1.0 by construction — the card shows the frame source so a reader can see this. Formula, weights and the caveat are in the `momentumFromPoolAttrs` comment in `src/score.ts`.

**Smart money (G1, PASS-only, downgrade-only)** — for candidates that already PASS, in pro mode only: 1 `top_traders` call (top 20 by realized PnL) + up to 3 wallet PnL calls. Real traders are separated from bots (buy+sell > 1,500 trades in the token) and never-bought wallets; each profiled wallet gets a stance (accumulating / holding / exited) and a label (proven_trader: 5+ sells, ≥60% win rate, realized PnL > 0; profitable; unprofitable; high_churn: >3,000 tokens lifetime; unreliable: lifetime PnL beyond the $500M sanity ceiling). The verdict over proven + profitable wallets only: `none` / `out` / `buying` / `holding` / `mixed`. Effect on the score is downgrade-only: buying/holding/none add 0, mixed −5, out −10 — smart money can never raise a score and, running only on already-PASS tokens, can never turn a FAIL into a PASS. Backfill for existing PASS tokens: `npm run smart-money`.

**Liquidity events (G4, PASS-only)** — for candidates that already PASS, in pro mode only: 1 `liquidity_events` call per pool (up to 3 pages, 50/page, newest first) + 1 `poolInfo` call for the current reserve. The 24h window counts adds and removes separately (the endpoint's history carries no initial add, so a net drain is never computed from add−remove); the drain share is removed-24h ÷ (current reserve + removed-24h) — the share of the pool's recent peak liquidity that was pulled. Levels: `clean` (no removes, +0 with a reason line), `watch` (≥10% of peak removed, −5), `danger` (≥50% of peak removed, −15 **and the verdict flips PASS → FAIL — the only G4 effect that flips a verdict, and only on measured evidence**: the events, the fresh reserve, and a migration check), `migrated` (danger-level drain but the token has another live pool with reserve ≥ $1,000 — the verdict stands, −5, with the new pool named), `unavailable` (endpoint 400 — the DEX is not tracked, e.g. pump-fun — recorded as a gap, never read as safe). The migration check (`tokenPools`, 1 call, only on a danger reading) exists because a drain can be a pool move, not a rug. **Measured live 5 Dec 2026:** Lucy — one remove of $92,802 (100.0% of peak), current reserve $0.01, no other pool → drain confirmed; Seter — one remove of $4,348 (99.9% of peak) on its DAMM v2 pool, but a meteora-dbc pool for the same mint holds $89,800 → migration, not a rug; American Crypto Reserve — 0 events, reserve $1.45M, clean. **Honest limit:** the endpoint covers PumpSwap + Meteora DAMM v2 only (19% of pools in our feed) — G4 is a partial-coverage early warning, strongest on graduated/migrated pools. Backfill + monitor: `npm run liquidity-watch`.

**How G4 differs from drainwatch** — drainwatch (margarinx2000/drainwatch, appeared 5 Dec 2026) is a standalone drain radar: it snapshots ~150 pools every ~10 minutes, ranks them by drain velocity and one-sidedness, and raises alerts with an exit-consequence estimate ($100/$1,000 sell: proceeds at alert vs an hour before), on a live site. It watches pools; it does not assess tokens, gives no verdict, and discovers no new pools. RugScout G4 is the opposite direction: the drain signal is an **input into a per-candidate PASS/FAIL verdict**, combined with the GT Score gate, Megafilter screening, Top Holders concentration, Solana RPC authority verification, and the smart-money stance — and the whole verdict, with its reasons, is written to the queryable SQLite decision log and the daily brief. A drainwatch alert says "this pool is draining"; a RugScout G4 verdict says "this token FAILS because its only pool lost 100% of its liquidity in 24 hours — $92,802 removed vs $0.01 left — here is the transaction, the sender, and the reserve before and after". Same raw fact, different product: one is a radar, the other is a verdict with evidence. Implementation differs too: drainwatch snapshots reserves itself; G4 reads the official CoinGecko `liquidity_events` endpoint (no rival uses it), with a fresh `poolInfo` reserve as the denominator and a `tokenPools` migration guard — the guard is what kept Seter from a wrong FAIL.

## Threshold calibration (empirical, from live data)

Thresholds are set from the tokens RugScout actually assessed — not guessed. Sample below: **299 tokens, 322 pools, 331 decisions, 21 cycles (4–5 Dec 2026, pro mode)**. Recompute with `/tmp/calib.mjs` (read-only over `data/rugscout.sqlite`) whenever the sample grows. Post-verification totals (5 Dec ~00:45 WIB): 335 tokens, 24 cycles, 371 decisions, 2 PASS — the percentiles below are from the 299-token snapshot; the conclusions did not change as the sample grew.

| Quantity | Measured | What it means for the threshold |
|---|---|---|
| GT Score | min 1.0 · p10 18.7 · p25 19.7 · **p50 20.8** · p75 23.9 · p90 42.9 · max 61.0 | Bimodal: a dense cluster at ~19–24 (the bulk of new pools) and a thin upper cluster at ~40–61. GT ≥ 50 admits 6/286 scored tokens (2.1%). |
| GT ≥ 40 / ≥ 45 / ≥ 50 | 47 / 14 / 6 tokens | Lowering the gate to 40 would admit ~29–37 extra tokens whose scores are 5–21 (median ~8) vs 33–46 for the two live PASS tokens — weak on every other dimension, not "near-PASS". No rug/pull outcome data exists to justify a lower gate, so **GT ≥ 50 is KEPT**. (The Builder Kit recipe's own default is 75; 50 is already the loose choice.) |
| Reserve (USD) | p10 $1,433 · p50 $1,930 · p90 $22,958 · all 322 pools ≥ $1,000 | The $1,000 discovery floor is non-binding beyond discovery — it filters nothing the feed doesn't already. **KEPT as-is** (discovery filter, not a scoring gate). |
| FDV (USD) | p10 $1,823 · p50 $3,807 · p90 $31,958 | Context only — no FDV gate exists and none is proposed. |
| Top-10 cap 50% | 4 of the 6 tokens with GT ≥ 50 failed on it (52.0%, 89.8%, 96.0%, 100.0% — CoinGecko distribution) | The cap is the only gate that bites at the top of the GT distribution. **KEPT at 50%**. |
| Scores | p50 0 · p75 0 · p90 12 · max 46; PASS tokens 33 and 46 | The score is informational — no score threshold gates PASS. Its range is compressed because the deductions that apply to nearly every new pool (honeypot unknown −10, unverified −5, concentration unknown −10) fire on ~100% of the sample (see dead signals below). |

**Dead signals in this sample (documented, not hidden):** honeypot status is `unknown` for 298/298 tokens (the gate never fires; every token takes −10); mint and freeze authorities are revoked for 298/298 (Pump.fun mints have no mint authority by construction — the authority gates never fire); `gt_verified` is false for 298/298 (every token takes −5); developer holding is `0.0` for all; `graduated` is null for all (no launchpad data). RPC top-10 share is null for 286/286 parsed tokens — the public RPC hard-429s `getTokenLargestAccounts` (verified live 4 Dec) — so concentration falls back to the CoinGecko distribution, present for only 30/299 tokens (29 of those > 50%). Momentum (G3) has no live distribution yet at the time of writing: the first cycle after this commit populates it, and the ±5 band is revisited after 100+ momentum readings accrue.

**Verdict:** no threshold changes in this round. The only gates doing real work in 299 live tokens are GT ≥ 50 (the binding constraint, ~95% of FAILs), top-10 > 50% (3 tokens, all at the top), NSFW (13) and no-GT-yet (13). PASS rate 2/299 (0.7%) is the honest selectivity of a new-pool scout, not a bug to fix by loosening the gate. Outcome data now exists (see Outcome tracking below): 1 of the 4 ever-PASS verdicts rugged — and it had already rugged **before** the verdict was issued. Nothing here justifies loosening the gate; if anything it justifies the G4 re-check before any PASS is trusted.

## Outcome tracking (+24h)

A PASS verdict is a prediction. `npm run outcome` measures what actually happened to it 24 hours later — the cheap answer to Gorustt's outcome tracking (the strongest rival feature: +1/+3/+6/+12/+24h checkpoints with RUN/RUG/LEAD TIME definitions). Definitions, adapted honestly from theirs:

| Outcome | Meaning |
|---|---|
| **RUN** | Token still alive / trading at +24h after the verdict. Two early forms exist, flagged `final=0` until the window elapses: **RUN (migrated)** — the assessed pool drained but the token lives in another pool with reserve ≥ $1,000 (a migration, NOT a rug); **RUN (early)** — before +24h, the token is demonstrably alive and trading (live-pool reserve ≥ $1,000 AND 24h volume > 0). Both are re-confirmed when +24h arrives; an early RUN can still flip to RUG if the token rugs before then. |
| **RUG** | Within 24h after the verdict, price −80% OR liquidity −70% (Gorustt's thresholds), with no other live pool ≥ $1,000. A RUG is **terminal**: once observed it is final even before +24h, because a rugged token cannot un-rug. **LEAD TIME** = first rug-signal time minus verdict time. It may be **negative** — the rug happened *before* the verdict was issued. That is recorded as-is, never hidden: it means the verdict was issued on an already-dead token, which is exactly the failure G4 was built to catch. |
| **PENDING** | +24h not yet reached and no terminal signal observed. |
| **UNKNOWN** | Not enough data to decide, with the reason — a number is never invented to fill the gap. |

Rules that keep the measurement honest: the migration guard is checked **before** any rug signal (a drained pool is a rug only if the token has no other live pool — the same order as G4); reserve-at-verdict is derived from the G4 row only when the drain timing makes it exact (drain before verdict → peak minus removed; drain after verdict → peak), otherwise it is NULL with a note; price-at-verdict is the last **buy** trade at/before the verdict, else the last minute-candle close, else the hourly candle (open if the verdict falls inside that hour, close otherwise) — see the two data quirks below. The command is idempotent (re-running never duplicates a row; final RUG rows are never overwritten, final RUN rows never regress to PENDING) and **never touches a score or verdict** — it writes only the `outcomes` table (plus the `calls_log` audit). Every run reports the verdict counts before/after and the flips on the reviewed mints (must be 0).

**Two CoinGecko data quirks found while building this (5 Dec 2026, verified live):** (1) on `pools/{address}/trades`, `price_to_in_usd` on a **sell** is the price of the token *received* (the quote token, e.g. SOL ≈ $64–67) — not the base token. Reading sells as the token price fake-RUGed PIXWOL at −100% in the first backfill run; the fix (buys only) is covered by unit tests. (2) An hourly OHLCV candle's **close** is contaminated by anything that happens later in that hour — Seter's 16:00 candle closes at $2.6e-9 because the drain hit at 16:57, eleven minutes *after* the 16:46 verdict; the candle's open ($0.000103) is the verdict-time price.

### Verdict vs reality, 24 hours later

Baseline (checked 5 Dec 2026 ~03:51 UTC; `npm run outcome`, 15 credits): **4 mints ever PASSed — 1 RUG, 2 RUN (early), 1 PENDING.** N=4 is far too small for percentages (Gorustt's own rule: N < 30 → no percentages, just the count), so no rate is claimed. The +24h windows for Lucy, Seter and ACR fall later today (16:40 / 16:46 / 17:55 UTC); PIXWOL's falls at 11:39 UTC. A re-run after those times finalises the early calls.

| Token | PASS verdict (score, decided) | Outcome | Price verdict → check | Reserve verdict → check | Lead time / evidence |
|---|---|---|---|---|---|
| **Lucy** (`LgehKpm7…`, pumpswap) | PASS 46, 4 Dec 16:40:07Z | **RUG** (final) | $0.00000528 → $0.00000528 (0.0% — already dead at verdict) | $0.0056 → $0.0057 (drain 100% of peak $92,802.07) | **−275.5 min** — the drain happened *before* the verdict: 1 remove of **$92,802.06** by `XmZ37DAikhTd1ajqL5JZhSEHBtEj4D1jeKNBYajqf48` at 2026-12-04T12:04:37Z, tx `TCy9QcMRdxuok2U6WcfZeow2SvXvV5YFKyvyLqFS9CxD6dr1kxRUqtqpbwuaigLoBKM6EWCPDkMpmwjSc47Pyre`; 1 pool only, reserve $0.01. The PASS was issued 4h35m after the rug. |
| **Seter** (`7m1ZuvFu…`, meteora-damm-v2) | PASS 33, 4 Dec 16:46:29Z | **RUN (migrated)** — early, re-confirmed at +24h | $0.00011489 → $0.00010275 (−10.6%, live pool) | assessed pool $4,350.35 → $2.69 (−99.9%) | Drain $4,347.69 by `HaogJHwD21uiUshittrCEKqZsu7txARSkML4SoEezHQY` at 16:57:43Z (11.2 min *after* the first PASS), tx `5rgZz9TBpMcZfYaoBh94mdBdfF6U7gM9SekchttSduqtgg8xqUGbHS5B8v81KV6XGEJG1jQZBDfjuV1dFb9ZmjR` — but the token lives on in a meteora-dbc pool `H8P26EjCNQgSykCKJ3kFmrDNxRphUs28MiD5CfNtc2T9` with reserve **$90,554.65**. Migration, not a rug. (The later FAIL on concentration — one wallet 92.15% — is the verdict's own story, not the outcome.) |
| **American Crypto Reserve** (`5MwByHK7…`, pumpswap) | PASS 23, 4 Dec 17:55:25Z | **RUN** (early, re-confirmed at +24h) | $0.6092 → $0.5475 (−10.1%) | at verdict: no snapshot (NULL, not invented); at check $1,478,478.09; G4 `clean`, 0 events | Alive and trading: 24h volume $842,500, reserve $1.48M. Weaker than at verdict (GT 52.7 → 34.9, which is why its live verdict later flipped to FAIL) — but a weaker RUN is still a RUN. |
| **Pixel Wolf 0** (`GC9RVht6…`, pump-fun) | PASS 15, 4 Dec 11:39:55Z | **PENDING** (due 5 Dec 11:39:55Z) | $0.00000294 → $0.00000096 (−67.4%) | at verdict: no snapshot (NULL — pump-fun pool, G4 endpoint does not cover it); at check $625.81 | No terminal signal yet; not demonstrably alive-trading (reserve $625 < $1,000, no trades since ~11:00Z). Note: this PASS lasted 8 minutes — re-assessed FAIL (GT 18.7) at 11:48:18Z the same day. First backfill run wrongly recorded it RUG (−100%) by reading a sell trade's SOL price as the token price; the row was deleted and recomputed after the buys-only fix. |

## Daily Pages snapshot (G10)

GitHub Pages serves `public/index.html` — the same file, the same URL
(https://jr11ikhsan.github.io/rugscout/). The old frozen demo snapshot
(5 Dec 2026 ~01:06 WIB, 428 tokens, 3 PASS) is replaced by a snapshot
regenerated daily from the live SQLite decision log. No server, no key,
no fetch at runtime: the page is one self-contained static HTML file
(zero JavaScript, zero network calls), so nothing secret can leak
through it.

Contents: generation timestamp (WIB + UTC) with a clear "snapshot
harian — angka bergerak, regenerate tiap hari" label; live counts
(cycles / tokens / decisions, PASS live, FAIL, NEEDS_REVIEW, conflicts,
CoinGecko calls + credits); the full watchlist (latest verdict per
mint: name, score, GT Score, G4 liquidity level, G19 +24h outcome);
the "verdict vs reality, 24 hours later" table (same rows as
§Outcome tracking above, rendered from the same `outcomes` table —
never hand-copied); the latest 20 decisions; the latest daily brief;
a short methodology note; "Data by CoinGecko API" attribution and the
repo link.

Refresh procedure (daily) — Pages serves the `gh-pages` branch, NOT master
(corrected 5 Des 11:15 WIB: pushing master alone does NOT update the live
page — verified firsthand: the 11:09 master push left the old snapshot served):

```bash
npm run outcome    # re-run +24h outcome finalization first (windows close in the evening)
npm run snapshot   # build + generate public/index.html + leak-check (exits non-zero on a leak)
git add public/index.html && git commit -m "docs(G10): daily Pages snapshot <date>"
git push origin master
# Deploy to the branch Pages actually serves:
rm -rf /tmp/gh-pages-deploy && git worktree add /tmp/gh-pages-deploy origin/gh-pages
cp public/index.html /tmp/gh-pages-deploy/index.html
cd /tmp/gh-pages-deploy && git add index.html && git commit -m "Pages: daily snapshot <date>" && git push origin HEAD:gh-pages
cd - && git worktree remove /tmp/gh-pages-deploy
# Verify: curl https://jr11ikhsan.github.io/rugscout/ — size must match public/index.html
# (the 4 JSON companions on gh-pages are the frozen 01:06 WIB files, kept for
# reference — the page is self-contained and does not fetch them)
```

Safety: `npm run snapshot` runs `scripts/check-snapshot-leak.mjs`
after every generate — it reads the `.env` values programmatically
and asserts that not one secret value (any `*KEY*` / `*TOKEN*` /
`*SECRET*` / `*PASSWORD*` / `*PRIVATE*` value ≥ 8 chars) appears in
the HTML. The script prints only key names + PASS/FAIL, never a
value. If it FAILs, do not commit — fix the generator first. The
generator itself never reads `.env` values into the page (it only
reads the DB), and the snapshot contains no API key, no RPC URL with
credentials, and no private endpoint. The DB read uses the same
`busy_timeout = 10s` as the other one-shot commands and retries on
`SQLITE_BUSY`, so a concurrent serve cycle cannot break the generate.

**Note: the daily cron `rugscout-daily-refresh` runs this refresh every day at
01:30 WIB from the main agent (set up 5 Dec 2026; script
`~/workspace/hackathon-long-tail/scripts/daily-refresh.sh`).** Disable it
after the Long Tail submission on 14 Dec 2026.

## Architecture

```mermaid
flowchart LR
    S[scheduler<br/>every 5 min] --> D[1 · Discovery<br/>Megafilter / new_pools<br/>~20 pools per cycle]
    D --> B[2 · Detail batch<br/>tokens/multi · 1 credit<br/>token/info: GT Score,<br/>honeypot, authorities]
    B --> R[3 · RPC verify<br/>Solana RPC mint check<br/>authorities · supply ·<br/>concentration]
    R --> SC[4 · Score<br/>deterministic deductions<br/>momentum ±5 · smart money<br/>PASS-only, downgrade-only<br/>liquidity G4 · drain → verdict]
    SC --> V{5 · Verdict<br/>hard gates decide}
    V -->|PASS / FAIL| L[(decision log<br/>permanent per mint)]
    V -->|conflict| N[NO score<br/>disagreement shown as-is]
    V -->|unparseable| NR[NEEDS_REVIEW<br/>no score]
    L --> BR[6 · Daily brief<br/>from the log only]
    L --> DB[(SQLite<br/>pools · tokens · decisions<br/>calls_log · cycles ·<br/>top_holders · momentum ·<br/>smart_money · briefs)]
    DB --> UI[dashboard<br/>public/ + API<br/>reads ONLY SQLite]
```

Two invariants hold across the whole pipeline: the agent never calls CoinGecko
directly (all calls go through the single `coingecko.ts` module, so no runaway call
can burn credits), and the UI never calls CoinGecko at all (the dashboard reads
only from SQLite). The scheduler is the only writer; the dashboard is a reader.

Storage: SQLite (`data/rugscout.sqlite` — gitignored) via Node's built-in `node:sqlite`. Tables: `pools`, `tokens` (permanent per-mint verdict), `decisions` (audit log), `calls_log` (quota audit), `briefs`, `cycles`, `top_holders` (CoinGecko Top Holders snapshot + provenance per mint), `momentum` (G3 buyer-share sub-score per mint, from the discovery pool row), `smart_money` (G1 top-trader verdict + profiled wallets per PASS mint), `liquidity_events` (G4 add/remove events + 24h aggregates + current reserve + migration guard per pool, with provenance), `outcomes` (G19 +24h outcome per ever-PASS mint: verdict reference, RUN/RUG/PENDING/UNKNOWN, final flag, prices + reserves at verdict and at check, lead time, evidence JSON with tx hash / pool addresses / endpoint sources, notes).

## Configuration

Copy `.env.example` to `.env`. Everything is env-driven; **never commit `.env` or any API key** (leaked keys disqualify the entry). Key settings:

| Variable | Default | Meaning |
|---|---|---|
| `COINGECKO_ENV` | `keyless` | `keyless` \| `demo` \| `pro` |
| `COINGECKO_DEMO_API_KEY` / `COINGECKO_PRO_API_KEY` | — | Keys, server-side only |
| `HAS_MEGAFILTER` / `HAS_TOP_HOLDERS` | auto from mode | Analyst-only features |
| `SOLANA_RPC_URL` | `https://api.mainnet-beta.solana.com` | Swap to any free RPC by changing this URL only |
| `SCOUT_POLL_MINUTES` | `5` | Discovery cadence (≥5 in Demo — quota math) |
| `SCOUT_MIN_GT_SCORE` | `50` | Pass threshold |
| `SCOUT_MAX_TOP10_SHARE_BPS` | `5000` | 50% top-10 cap (excl. pool) |
| `SCOUT_PORT` | `8787` | Dashboard port |

## API (dashboard backend)

- `GET /api/status` — mode, flags, thresholds, quota summary
- `GET /api/watchlist` — assessed tokens with verdicts, reasons, signals, provenance
- `GET /api/decisions` — decision log (latest 100)
- `GET /api/brief[?date=YYYY-MM-DD]` — daily brief (Markdown + summary)
- `GET /api/token?mint=…` — token + on-demand pool context (OHLCV + trades)
- `POST /api/run` — trigger one scout cycle now
- `POST /api/refresh` — refresh watchlist prices

## Screenshots

All screenshots are real captures of the live dashboard running in keyless mode on 4 Dec 2026 (89 tokens assessed, 0 PASS yet — new pools mostly fail on GT Score; that is the honest result, not a mock). Mode badges show `keyless (GeckoTerminal)`, Megafilter OFF, Top Holders OFF — both flip ON when the Analyst key arrives.

![Watchlist — token cards with verdicts, reasons and Top Holders status](docs/screenshots/01-watchlist.png)
*Watchlist: token cards with verdict pills, scores, reasons, and the Top Holders line ("not fetched — Analyst key needed").*

![Decision log — every verdict with its cycle and reasons](docs/screenshots/02-decisions.png)
*Decision log: the audit trail — every verdict, cycle id, timestamp and reasons.*

![Daily brief — generated from the decision log, no invented numbers](docs/screenshots/03-brief.png)
*Daily brief: generated from the stored decision log — every figure traceable to an assessment.*

![Dashboard tour — watchlist → decision log → daily brief](docs/screenshots/demo-cycle.gif)
*Animated tour of the dashboard (watchlist → decision log → daily brief), 8 seconds, looping.*

Additional capture (extra, not counted in the four above): token card with pool context open — OHLCV candles + last ≤300 trades (24h), each with its source endpoint and `fetched_at` ([04-token-context.png](docs/screenshots/04-token-context.png)).

Fresh captures, pro mode (5 Dec 2026, 30 cycles, 423 tokens, 3 PASS — Megafilter ON, Top Holders ON):

![Autonomy panel — every recent cycle, next run, and the 3 PASS tokens](docs/screenshots/slay-autonomy.png)
*Autonomy panel: "How it runs itself" — 5 recent cycles, next cycle countdown, and the passed-tokens list.*

![Lucy — PASS 46/100 with Top Holders table and smart-money holding 3/3](docs/screenshots/slay-pass-lucy.png)
*Lucy PASS 46/100: GT 61.0, authorities revoked on-chain, Top Holders top-10 at 3.4% of supply, smart money holding 3 of 3 proven traders.*

![Seter — PASS 35/100, smart money mixed](docs/screenshots/slay-pass-seter.png)
*Seter PASS 35/100: GT 65.4, smart money mixed — 1 of 3 proven traders still in, 2 out.*

![American Crypto Reserve — PASS 23/100, newest PASS](docs/screenshots/slay-pass-acr.png)
*American Crypto Reserve PASS 23/100: GT 52.7, momentum +5 — with the developer still holding 99.86% of supply shown plainly as a −10.*

![Decision log — the audit trail](docs/screenshots/slay-decisions.png)
*Decision log: every verdict with cycle id, timestamp and reasons.*

![Daily brief — generated from the decision log](docs/screenshots/slay-brief.png)
*Daily brief (4 Dec): header stats (3 PASS / 420 FAIL / 412 assessed at capture time), autonomy panel, and the brief itself — no invented numbers.*

Demo video (≤ 3 minutes): script ready in the research folder (`DEMO-VIDEO-SCRIPT.md`); recording + upload by the main agent + Ikhsan.

## License

Apache-2.0. Built during the Long Tail hackathon (1–15 Dec 2026).
