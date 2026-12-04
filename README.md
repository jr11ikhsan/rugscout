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
| [1] Discovery (Analyst) | `GET /onchain/pools/megafilter` | Server-side mass screening; **Analyst-only**, behind feature flag `HAS_MEGAFILTER`. **Status M1 (4 Dec 2026): code-ready — relationships (`base_token`/`quote_token`/`dex`) are parsed from the envelope and pools without them are skipped, never invented; verified against a sample official-shaped envelope (5/5 checks). Live verification pending the Analyst key (see `docs/KEY-ARRIVAL.md`).** |
| [3] Detail batch | `GET /networks/solana/tokens/multi/{addresses}` | Many tokens in **1 credit** (1 request = 1 credit, any payload size) |
| [3] Security centre | `GET /networks/solana/tokens/{address}/info` | GT Score + `gt_score_details`, `mint_authority` / `freeze_authority` (strings `"yes"`/`"no"`, not booleans), `is_honeypot` (`"yes"`/`"no"`/`"unknown"`), holder distribution (Beta), `gt_verified`, launchpad graduation |
| [4] Concentration (Analyst) | `GET /networks/solana/tokens/{address}/top_holders` (`holders=40`, Solana max) | Top holders with addresses. **Status M1 (4 Dec 2026): wired into the pipeline — fetched only for candidates that would otherwise PASS** (holder data can only downgrade a verdict, never rescue one, so calling it for already-failed tokens would burn credits for zero decision value); stored in SQLite with provenance (`source` + `fetched_at`); shown on the token card and in `/api/token`; top-10 (excl. pool accounts) above the 50% cap → FAIL, material disagreement vs Solana RPC (>20pp) → CONFLICT with no final score. **Live verification pending the Analyst key.** When the flag is off, the Demo path (RPC + `token/info` distribution) runs unchanged. |
| [5] Context (on demand) | `GET /networks/solana/pools/{address}/ohlcv/{timeframe}` + `…/trades` | Pool OHLCV is the **only** OHLCV in Demo (token OHLCV is Pro-only); trades are "≤300 last trades (24h)" — never claimed as "all trades" |
| [6] Watchlist refresh | `GET /simple/networks/solana/token_price/{addresses}` | ≤100 tokens in 1 credit |

**Modes** (`COINGECKO_ENV` in `.env`):
- `keyless` (default) — public GeckoTerminal API, no key, same onchain endpoints. This is how Milestone 0 runs.
- `demo` — `https://api.coingecko.com/api/v3` + `x-cg-demo-api-key`.
- `pro` — `https://pro-api.coingecko.com/api/v3` + `x-cg-pro-api-key` (hackathon Analyst key, free until 31 Dec 2026).

Megafilter and Top Holders stay **off** unless the mode is `pro` or the flag is explicitly set to `true` — and only after a live 200 proves the endpoint works (the Demo 403-vs-200 test for Megafilter is still pending a key; see `BUILD-LOG.md` in the research folder and `docs/KEY-ARRIVAL.md` for the exact steps when the key arrives). The product keeps a working Demo path so it does not die when the Analyst key expires on 31 Dec 2026. **Status 4 Dec 2026 (M1):** both features are code-ready and verified against sample official-shaped payloads (15/15 checks in the M1 test); live verification is pending the Analyst key — no live result is claimed. `npm run probe` checks both endpoints in one shot once a key is configured (prints only HTTP status, never the key).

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

## Architecture

```
scheduler (poll ≥5 min) ──► CoinGecko (coingecko.ts, 1 module) ──► SQLite
                        └─► Solana RPC (solana.ts, read-only) ──►  pools / tokens
dashboard (public/ + API) reads ONLY from SQLite ───────────────►  decisions / calls_log
agent never calls CoinGecko directly; UI never calls CoinGecko at all.
```

Storage: SQLite (`data/rugscout.sqlite` — gitignored) via Node's built-in `node:sqlite`. Tables: `pools`, `tokens` (permanent per-mint verdict), `decisions` (audit log), `calls_log` (quota audit), `briefs`, `cycles`, `top_holders` (CoinGecko Top Holders snapshot + provenance per mint).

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

Demo video (≤ 3 minutes): script ready in the research folder (`DEMO-VIDEO-SCRIPT.md`); recording + upload by the main agent + Ikhsan.

## License

Apache-2.0. Built during the Long Tail hackathon (1–15 Dec 2026).
