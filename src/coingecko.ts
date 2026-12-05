// RugScout — the ONE module that talks to CoinGecko.
// All CoinGecko/GeckoTerminal calls in the whole product go through here, so
// caching, rate-limit handling, quota logging and per-field provenance are
// centralised and the assessing agent never calls the API directly.
//
// Modes (COINGECKO_ENV):
//   keyless — public GeckoTerminal API https://api.geckoterminal.com/api/v2, no key.
//             Same onchain endpoints as the CoinGecko API, minus the /onchain prefix.
//   demo    — https://api.coingecko.com/api/v3 + x-cg-demo-api-key, paths /onchain/...
//   pro     — https://pro-api.coingecko.com/api/v3 + x-cg-pro-api-key, paths /onchain/...
// Method names were NOT guessed from the SDK: every endpoint below was verified
// live (HTTP 200, real payload) on 2026-12-04 — see BUILD-LOG. Megafilter is
// Analyst-only per docs and its Demo 403-vs-200 test is still pending a key.
import { config } from "./config.js";

export interface Provenance {
  /** Exact endpoint that produced the value, e.g. GET /networks/solana/tokens/{mint}/info */
  source: string;
  /** ISO timestamp the response was received. */
  fetchedAt: string;
  /** Mint or pool address that was queried. */
  address: string;
}

export interface Grounded<T> {
  value: T;
  provenance: Provenance;
}

export class FeatureUnavailableError extends Error {
  constructor(feature: string) {
    super(`${feature} is not available in ${config.cgEnv} mode (flag off).`);
    this.name = "FeatureUnavailableError";
  }
}

/* ------------------------------------------------------------------ types */

export interface PoolAttrs {
  address: string;
  name: string;
  pool_created_at: string | null;
  fdv_usd: string | null;
  market_cap_usd: string | null;
  reserve_in_usd: string | null;
  base_token_price_usd: string | null;
  volume_usd?: { h24?: string | null; h6?: string | null; h1?: string | null };
  price_change_percentage?: Record<string, string | null>;
  transactions?: Record<string, { buys: number; sells: number; buyers: number; sellers: number }>;
}

export interface PoolItem {
  id: string;
  attributes: PoolAttrs;
  baseMint: string | null;
  quoteMint: string | null;
  dexId: string | null;
}

export interface TokenAttrs {
  address: string;
  name: string;
  symbol: string;
  decimals: number | null;
  price_usd: string | null;
  fdv_usd: string | null;
  market_cap_usd: string | null;
  total_supply: string | null;
  volume_usd?: { h24?: string | null };
}

export interface TokenInfoAttrs {
  address: string;
  name: string;
  symbol: string;
  decimals: number | null;
  gt_score: number | null;
  gt_score_details?: Record<string, number> | null;
  gt_verified: boolean | null;
  holders?: {
    count: number | null;
    distribution_percentage?: { top_10?: string | null; "11_20"?: string | null; "21_40"?: string | null; rest?: string | null } | null;
    last_updated?: string | null;
  } | null;
  mint_authority: string | null; // "yes" | "no" | "unknown" — a STRING in the official response, not a boolean
  freeze_authority: string | null;
  is_honeypot: string | null; // "yes" | "no" | "unknown" — "unknown" means unknown, NEVER "safe"
  is_nsfw: boolean | null;
  developer_address?: string | null;
  developer_holding_percentage?: string | null;
  launchpad_details?: {
    graduation_percentage?: number | null;
    completed?: boolean | null;
    completed_at?: string | null;
  } | null;
}

export interface WalletPnlAttrs {
  total_realized_pnl_usd?: string | null;
  total_tokens?: number;
  token_stats?: Array<{
    address: string;
    realized_pnl_usd?: string | null;
    unrealized_pnl_usd?: string | null;
    total_buy_count?: number;
    total_sell_count?: number;
    total_buy_usd?: string | null;
    total_sell_usd?: string | null;
  }>;
}

export interface LiquidityEvent {
  kind: "add" | "remove"; // direction is carried by kind — amounts are always positive
  volumeUsd: number | null; // combined USD value of both tokens in the event
  baseAmount: string | null;
  quoteAmount: string | null;
  txFrom: string | null; // sender of the add/remove (future: deployer attribution)
  txHash: string | null;
  blockTimestamp: string | null; // ISO timestamp of the event
  blockNumber: number | null;
}

export interface CallRecord {
  endpoint: string;
  status: number;
  ms: number;
  at: string;
  credits: number; // 1 request = 1 credit on CoinGecko; 0 in keyless mode
}

/* ------------------------------------------------------------- the client */

const NETWORK = "solana";

export class CoinGeckoClient {
  readonly mode: string;
  private base: string;
  private onchainPrefix: string; // "" on GeckoTerminal, "/onchain" on CoinGecko API
  private keyHeader: string | null = null;
  private key: string | null = null;
  private calls: CallRecord[] = [];
  private consecutive429 = 0;
  private lastCallAt = 0;

  constructor() {
    const useKeyless =
      config.cgEnv === "keyless" ||
      (config.cgEnv === "demo" && !config.demoKey) ||
      (config.cgEnv === "pro" && !config.proKey);
    if (useKeyless) {
      this.mode = "keyless-geckoterminal";
      this.base = "https://api.geckoterminal.com/api/v2";
      this.onchainPrefix = "";
    } else if (config.cgEnv === "demo") {
      this.mode = "demo";
      this.base = "https://api.coingecko.com/api/v3";
      this.onchainPrefix = "/onchain";
      this.keyHeader = "x-cg-demo-api-key";
      this.key = config.demoKey;
    } else {
      this.mode = "pro";
      this.base = "https://pro-api.coingecko.com/api/v3";
      this.onchainPrefix = "/onchain";
      this.keyHeader = "x-cg-pro-api-key";
      this.key = config.proKey;
    }
  }

  get hasMegafilter(): boolean {
    return config.hasMegafilter;
  }
  get hasTopHolders(): boolean {
    return config.hasTopHolders;
  }
  get callLog(): CallRecord[] {
    return this.calls;
  }
  get creditsUsed(): number {
    return this.calls.reduce((s, c) => s + c.credits, 0);
  }

  private async get<T>(path: string, label: string, retried = false): Promise<{ data: T; fetchedAt: string }> {
    // Pace calls: the keyless GeckoTerminal endpoint is a SHARED rate limit —
    // a burst of per-candidate token/info calls 429s fast (verified live
    // 2026-12-04). 1.2s gap keyless, 0.3s with a key.
    const gapMs = this.mode === "keyless-geckoterminal" ? 1200 : 300;
    const now = Date.now();
    const waitGap = this.lastCallAt + gapMs - now;
    if (waitGap > 0) await new Promise((r) => setTimeout(r, waitGap));
    this.lastCallAt = Date.now();
    const url = `${this.base}${path}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.keyHeader && this.key) headers[this.keyHeader] = this.key;
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      this.calls.push({ endpoint: label, status: 0, ms: Date.now() - started, at: new Date().toISOString(), credits: 0 });
      throw new Error(`CoinGecko fetch failed (${label}): ${(err as Error).message}`);
    }
    const ms = Date.now() - started;
    const fetchedAt = new Date().toISOString();
    this.calls.push({
      endpoint: label,
      status: res.status,
      ms,
      at: fetchedAt,
      credits: this.mode === "keyless-geckoterminal" ? 0 : 1,
    });
    if (res.status === 429) {
      this.consecutive429 += 1;
      // Retry-After may be absent or 0 on GeckoTerminal — never back off 0s.
      const waitSec = Math.max(Number(res.headers.get("Retry-After") ?? 60) || 60, 5);
      const backoffMs = Math.min(waitSec * 1000 * 2 ** Math.min(this.consecutive429 - 1, 3), 8 * 60_000);
      console.warn(`[coingecko] 429 on ${label} — backing off ${Math.round(backoffMs / 1000)}s (streak ${this.consecutive429})`);
      await new Promise((r) => setTimeout(r, backoffMs));
      if (!retried) return this.get<T>(path, label, true); // one retry, then give up for this cycle
      throw new Error(`CoinGecko 429 rate limited (${label}); backed off, retry next cycle`);
    }
    this.consecutive429 = 0;
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      throw new Error(`CoinGecko ${res.status} on ${label}: ${body}`);
    }
    return { data: (await res.json()) as T, fetchedAt };
  }

  private prov(source: string, address: string, fetchedAt: string): Provenance {
    return { source, fetchedAt, address };
  }

  /** [1] Discovery (Demo/keyless path): newest pools on Solana, raw feed. */
  async newPools(page = 1): Promise<Grounded<PoolItem[]>> {
    const label = `GET /networks/${NETWORK}/new_pools`;
    const { data, fetchedAt } = await this.get<{
      data: Array<{
        id: string;
        attributes: PoolAttrs;
        relationships?: {
          base_token?: { data?: { id?: string } };
          quote_token?: { data?: { id?: string } };
          dex?: { data?: { id?: string } };
        };
      }>;
    }>(`${this.onchainPrefix}/networks/${NETWORK}/new_pools?page=${page}&include=base_token,quote_token,dex`, label);
    const pools: PoolItem[] = (data.data ?? []).map((p) => ({
      id: p.id,
      attributes: p.attributes,
      baseMint: p.relationships?.base_token?.data?.id?.replace(`${NETWORK}_`, "") ?? null,
      quoteMint: p.relationships?.quote_token?.data?.id?.replace(`${NETWORK}_`, "") ?? null,
      dexId: p.relationships?.dex?.data?.id ?? null,
    }));
    return { value: pools, provenance: this.prov(label, NETWORK, fetchedAt) };
  }

  /** [1] Discovery (Analyst path): server-side screening. Analyst-only.
   *  The response is the same JSON:API envelope as new_pools: each pool
   *  carries relationships.base_token / quote_token / dex. Those are parsed
   *  exactly like newPools() — the agent dedups on baseMint, so a pool
   *  without a base_token relationship is USELESS to the pipeline and is
   *  skipped with a warning, never invented. */
  async megafilter(params: Record<string, string | number>, opts?: { bypassFlag?: boolean }): Promise<Grounded<PoolItem[]>> {
    if (!this.hasMegafilter && !opts?.bypassFlag) throw new FeatureUnavailableError("Megafilter");
    const qs = new URLSearchParams({ networks: NETWORK, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) });
    const label = "GET /onchain/pools/megafilter";
    const { data, fetchedAt } = await this.get<{
      data: Array<{
        id: string;
        attributes: PoolAttrs;
        relationships?: {
          base_token?: { data?: { id?: string } };
          quote_token?: { data?: { id?: string } };
          dex?: { data?: { id?: string } };
        };
      }>;
    }>(
      `${this.onchainPrefix}/pools/megafilter?${qs}`,
      label,
    );
    const pools: PoolItem[] = [];
    for (const p of data.data ?? []) {
      const baseMint = p.relationships?.base_token?.data?.id?.replace(`${NETWORK}_`, "") ?? null;
      const quoteMint = p.relationships?.quote_token?.data?.id?.replace(`${NETWORK}_`, "") ?? null;
      const dexId = p.relationships?.dex?.data?.id ?? null;
      if (!baseMint || !quoteMint) {
        // Do NOT invent mints: without base/quote the pool cannot be deduped
        // or assessed, so it is dropped and the gap is logged loudly.
        console.warn(`[coingecko] megafilter pool ${p.id} has no base_token/quote_token relationship — skipping (mints not invented).`);
        continue;
      }
      pools.push({ id: p.id, attributes: p.attributes, baseMint, quoteMint, dexId });
    }
    return { value: pools, provenance: this.prov(label, NETWORK, fetchedAt) };
  }

  /** [3] Detail batch: many tokens in ONE credit (1 request = 1 credit). */
  async tokensMulti(mints: string[]): Promise<Grounded<TokenAttrs[]>> {
    const label = `GET /networks/${NETWORK}/tokens/multi/{addresses}`;
    const { data, fetchedAt } = await this.get<{ data: Array<{ attributes: TokenAttrs }> }>(
      `${this.onchainPrefix}/networks/${NETWORK}/tokens/multi/${mints.join(",")}`,
      label,
    );
    return { value: (data.data ?? []).map((d) => d.attributes), provenance: this.prov(label, mints.join(","), fetchedAt) };
  }

  /** [3] Token Info — the security centre: GT Score, mint/freeze authority, honeypot. */
  async tokenInfo(mint: string): Promise<Grounded<TokenInfoAttrs>> {
    const label = `GET /networks/${NETWORK}/tokens/{address}/info`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: TokenInfoAttrs } }>(
      `${this.onchainPrefix}/networks/${NETWORK}/tokens/${mint}/info`,
      label,
    );
    return { value: data.data.attributes, provenance: this.prov(label, mint, fetchedAt) };
  }

  /** [5] Pool OHLCV — the ONLY OHLCV available in Demo/keyless (token OHLCV is Pro-only). */
  async poolOhlcv(poolAddress: string, timeframe: "hour" | "minute" | "day" = "hour", limit = 24): Promise<Grounded<number[][]>> {
    const label = `GET /networks/${NETWORK}/pools/{address}/ohlcv/{timeframe}`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: { ohlcv_list: number[][] } } }>(
      `${this.onchainPrefix}/networks/${NETWORK}/pools/${poolAddress}/ohlcv/${timeframe}?limit=${limit}`,
      label,
    );
    return { value: data.data.attributes.ohlcv_list ?? [], provenance: this.prov(label, poolAddress, fetchedAt) };
  }

  /** [5] Last ≤300 trades of a pool (last 24h) — never claim "all trades". */
  async poolTrades(poolAddress: string): Promise<Grounded<Array<{ kind: string; tx_hash: string; block_timestamp: string; price_to_in_usd: string | null }>>> {
    const label = `GET /networks/${NETWORK}/pools/{address}/trades`;
    const { data, fetchedAt } = await this.get<{ data: Array<{ attributes: Record<string, unknown> }> }>(
      `${this.onchainPrefix}/networks/${NETWORK}/pools/${poolAddress}/trades`,
      label,
    );
    const trades = (data.data ?? []).map((t) => {
      const a = t.attributes as Record<string, string>;
      return { kind: a.kind, tx_hash: a.tx_hash, block_timestamp: a.block_timestamp, price_to_in_usd: a.price_to_in_usd ?? null };
    });
    return { value: trades, provenance: this.prov(label, poolAddress, fetchedAt) };
  }

  /** [6] Watchlist price refresh — up to 100 tokens in ONE credit.
   *  CoinGecko caps this call at 100 addresses (HTTP 400 above that) —
   *  callers with a longer list must chunk; see refreshWatchlistPrices. */
  async tokenPriceBatch(mints: string[]): Promise<Grounded<Record<string, string>>> {
    const label = `GET /simple/networks/${NETWORK}/token_price/{addresses}`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: { token_prices: Record<string, string> } } }>(
      `${this.onchainPrefix}/simple/networks/${NETWORK}/token_price/${mints.join(",")}?include_24hr_change=true`,
      label,
    );
    return { value: data.data.attributes.token_prices ?? {}, provenance: this.prov(label, mints.join(","), fetchedAt) };
  }

  /** [7] Smart money (G1, PASS-only): top traders of a token by realized PnL.
   *  Params follow the Builder Kit trading-screener recipe exactly:
   *  `traders=20&sort=realized_pnl_usd_desc`. LIVE ENVELOPE (verified
   *  5 Dec 2026, HTTP 200): a single resource —
   *  `data: { attributes: { traders: [{ address, realized_pnl_usd,
   *  unrealized_pnl_usd, token_balance, average_buy_price_usd,
   *  average_sell_price_usd, total_buy_count, total_sell_count,
   *  total_buy_token_amount, total_sell_token_amount, total_buy_usd,
   *  total_sell_usd, explorer_url }] } }`. `token_balance`/`unrealized`
   *  are null when the trader fully exited. Amounts are STRING decimals —
   *  callers parse them with Number(), never with parseInt. */
  async topTraders(
    mint: string,
  ): Promise<
    Grounded<
      Array<{
        address: string;
        realized_pnl_usd: string | null;
        unrealized_pnl_usd: string | null;
        token_balance: string | null;
        total_buy_count: number;
        total_sell_count: number;
        total_buy_usd: string | null;
        total_sell_usd: string | null;
      }>
    >
  > {
    const label = `GET /networks/${NETWORK}/tokens/{address}/top_traders`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: { traders: Array<Record<string, unknown>> } } }>(
      `${this.onchainPrefix}/networks/${NETWORK}/tokens/${mint}/top_traders?traders=20&sort=realized_pnl_usd_desc`,
      label,
    );
    const traders = (data.data.attributes.traders ?? []).map((t) => {
      const a = t as Record<string, string | number | null>;
      return {
        address: String(a.address ?? ""),
        realized_pnl_usd: (a.realized_pnl_usd as string | null) ?? null,
        unrealized_pnl_usd: (a.unrealized_pnl_usd as string | null) ?? null,
        token_balance: (a.token_balance as string | null) ?? null,
        total_buy_count: Number(a.total_buy_count ?? 0),
        total_sell_count: Number(a.total_sell_count ?? 0),
        total_buy_usd: (a.total_buy_usd as string | null) ?? null,
        total_sell_usd: (a.total_sell_usd as string | null) ?? null,
      };
    });
    return { value: traders, provenance: this.prov(label, mint, fetchedAt) };
  }

  /** [7] Smart money (G1, PASS-only): lifetime PnL summary of one wallet.
   *  Params follow the recipe: `networks=solana&sort=total_buy_usd_desc&
   *  per_page=50` — the 50 largest positions BY BUY SIZE, so the win rate
   *  is not skewed toward the wallet's best trades the way a
   *  realized-PnL sort would be. LIVE ENVELOPE (verified 5 Dec 2026 by
   *  direct probe, HTTP 200: wallet AuVdbG7N… realized=100.29, tokens=2;
   *  full shape per the docs reference, incl. `networks[]` breakdown):
   *  `data: { attributes: { wallet_address, total_realized_pnl_usd,
   *  total_unrealized_pnl_usd, total_tokens, networks: [...], token_stats:
   *  [{ network, address, name, symbol, realized_pnl_usd,
   *  unrealized_pnl_usd, total_buy_count, total_sell_count,
   *  total_buy_usd, total_sell_usd, ... }] } }`. NOTE: `networks` is
   *  REQUIRED (400 without it). BUG CAUGHT LIVE 5 Dec 2026: the first
   *  implementation built `${onchainPrefix}/onchain/wallets/...` — a
   *  DOUBLED `/onchain` segment — and every call 404'd ("Not found");
   *  the backfill stored verdict "none" for both PASS tokens on that
   *  basis. Fixed to a single prefix; backfill re-run after the fix. */
  async walletPnl(address: string): Promise<Grounded<WalletPnlAttrs>> {
    const label = `GET /onchain/wallets/{address}/pnl`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: WalletPnlAttrs } }>(
      `${this.onchainPrefix}/wallets/${address}/pnl?networks=${NETWORK}&sort=total_buy_usd_desc&per_page=50`,
      label,
    );
    return { value: data.data.attributes, provenance: this.prov(label, address, fetchedAt) };
  }

  /** Analyst-only: top holders with addresses (Solana max 40).
   *  `holders=40` asks for the full Solana-maximum list; the caller's
   *  scoring code sums only the top 10 (excluding pool accounts).
   *  LIVE ENVELOPE (verified 4 Dec 2026, HTTP 200): a SINGLE resource —
   *  `data: { id, type: "top_holder", attributes: { last_updated_at,
   *  holders: [{ rank, address, label, amount, percentage, value }] } }`.
   *  The M1 code wrongly assumed `data` was an ARRAY of `{attributes}`
   *  items (like pool trades) — live it is an object, so the parser
   *  threw "(data.data ?? []).map is not a function". Fixed 4 Dec 2026.
   *  Response `percentage` is read as PERCENT of supply (same unit family
   *  as token/info holders.distribution_percentage); if the live payload
   *  turns out to use fractions instead, score.ts refuses the value
   *  (sum > 100% is impossible) rather than scoring on a wrong unit. */
  async topHolders(mint: string, opts?: { bypassFlag?: boolean }): Promise<Grounded<Array<{ address: string; percentage: string }>>> {
    if (!this.hasTopHolders && !opts?.bypassFlag) throw new FeatureUnavailableError("Top Holders");
    const label = `GET /networks/${NETWORK}/tokens/{address}/top_holders`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: { holders: Array<Record<string, unknown>> } } }>(
      `${this.onchainPrefix}/networks/${NETWORK}/tokens/${mint}/top_holders?holders=40`,
      label,
    );
    const holders = (data.data.attributes.holders ?? []).map((h) => {
      const a = h as Record<string, string>;
      return { address: a.address, percentage: a.percentage ?? a.share ?? "unknown" };
    });
    return { value: holders, provenance: this.prov(label, mint, fetchedAt) };
  }
  /** [8b] Single pool (G4 denominator): current reserve/FDV of one pool.
   *  G4 needs a CURRENT reserve to judge a removal honestly: the reserve
   *  stored at discovery is minutes old for a fresh candidate (fine) but
   *  hours stale for a backfill re-check (a $92k remove vs a $73k
   *  discovery-time reserve reads as 126% — nonsense). The honest
   *  denominator is (current reserve + removed in 24h): the share of the
   *  pool's recent peak liquidity that was pulled. 1 credit per call in
   *  pro mode; only ever called for PASS tokens, next to the
   *  liquidity_events call. */
  async poolInfo(poolAddress: string): Promise<Grounded<PoolAttrs>> {
    const label = `GET /networks/${NETWORK}/pools/{address}`;
    const { data, fetchedAt } = await this.get<{ data: { attributes: PoolAttrs } }>(
      `${this.onchainPrefix}/networks/${NETWORK}/pools/${poolAddress}`,
      label,
    );
    return { value: data.data.attributes, provenance: this.prov(label, poolAddress, fetchedAt) };
  }

  /** [8c] Top pools of one token (G4 migration guard): a drained pool is
   *  a rug ONLY if the token has no other live pool — liquidity can
   *  legitimately MOVE (graduation/migration) to a new pool. Before a
   *  danger drain flips a PASS verdict to FAIL, the caller checks this
   *  list: any other pool with reserve ≥ $1,000 means "migrated, not
   *  rugged" and the flip is withheld. 1 credit per call, only ever
   *  called when a drain is detected (rare). */
  async tokenPools(mint: string): Promise<
    Grounded<Array<{ address: string; name: string; reserveUsd: number | null; dexId: string | null }>>
  > {
    const label = `GET /networks/${NETWORK}/tokens/{address}/pools`;
    const { data, fetchedAt } = await this.get<{
      data: Array<{
        id: string;
        attributes: PoolAttrs;
        relationships?: { dex?: { data?: { id?: string } } };
      }>;
    }>(`${this.onchainPrefix}/networks/${NETWORK}/tokens/${mint}/pools`, label);
    const num = (s: string | null | undefined): number | null => {
      if (s === null || s === undefined || s === "") return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    return {
      value: (data.data ?? []).map((p) => ({
        address: p.attributes.address ?? p.id.replace(`${NETWORK}_`, ""),
        name: p.attributes.name,
        reserveUsd: num(p.attributes.reserve_in_usd),
        dexId: p.relationships?.dex?.data?.id ?? null,
      })),
      provenance: this.prov(label, mint, fetchedAt),
    };
  }

  /** [8] Liquidity events (G4, early-warning rug): add/remove liquidity
   *  of ONE pool, newest first (assumed — verified by live probe, see
   *  BUILD-LOG G4). Analyst+ plan. Docs (read firsthand 5 Dec 2026,
   *  `pool-liquidity-events-contract-address`):
   *  `GET /onchain/networks/{network}/pools/{pool_address}/liquidity_events`
   *  Params: `kind` (add/remove), `volume_in_usd_greater_than`, `cursor`,
   *  `per_page` (default 20, max 50). Response JSON:API —
   *  `data[].attributes`: block_number, tx_hash, tx_from_address (the
   *  SENDER of the add/remove), block_timestamp, kind, base/quote_token
   *  _address, base/quote_token_amount (STRING, always POSITIVE — the
   *  direction is carried by `kind`, never by the sign),
   *  base/quote_token_price_in_usd, volume_in_usd (STRING, combined USD
   *  value of both tokens). `meta.next_cursor` for the next page (null on
   *  the last page); an invalid/expired cursor returns 400.
   *  HARD COVERAGE LIMIT (docs): on Solana ONLY PumpSwap + Meteora DAMM
   *  v2 are supported — any other DEX returns 400. A pool on a supported
   *  DEX with no events returns 200 + `data: []`, not 404. Callers treat
   *  a 400 as "endpoint does not cover this pool's DEX" (recorded as
   *  `unavailable`, never as a failure or a signal). Up to 3 pages
   *  (150 events) are fetched; `truncated` is true when more pages
   *  remain — the signal then covers only the newest 150 events, and
   *  says so. */
  async liquidityEvents(
    poolAddress: string,
    maxPages = 3,
  ): Promise<Grounded<{ events: LiquidityEvent[]; truncated: boolean }>> {
    const label = `GET /networks/${NETWORK}/pools/{address}/liquidity_events`;
    const events: LiquidityEvent[] = [];
    let cursor: string | null | undefined;
    let truncated = false;
    let firstFetchedAt = "";
    for (let page = 0; page < maxPages; page++) {
      const qs = new URLSearchParams({ per_page: "50" });
      if (cursor) qs.set("cursor", cursor);
      const { data, fetchedAt } = await this.get<{
        data: Array<{ attributes: Record<string, unknown> }>;
        meta?: { next_cursor?: string | null };
      }>(`${this.onchainPrefix}/networks/${NETWORK}/pools/${poolAddress}/liquidity_events?${qs}`, label);
      if (!firstFetchedAt) firstFetchedAt = fetchedAt;
      for (const d of data.data ?? []) {
        const a = d.attributes as Record<string, unknown>;
        const fnum = (v: unknown): number | null => {
          if (v === null || v === undefined || v === "") return null;
          const x = Number(v);
          return Number.isFinite(x) ? x : null;
        };
        events.push({
          kind: a.kind === "remove" ? "remove" : "add",
          volumeUsd: fnum(a.volume_in_usd),
          baseAmount: typeof a.base_token_amount === "string" ? a.base_token_amount : null,
          quoteAmount: typeof a.quote_token_amount === "string" ? a.quote_token_amount : null,
          txFrom: typeof a.tx_from_address === "string" ? a.tx_from_address : null,
          txHash: typeof a.tx_hash === "string" ? a.tx_hash : null,
          blockTimestamp: typeof a.block_timestamp === "string" ? a.block_timestamp : null,
          blockNumber: typeof a.block_number === "number" ? a.block_number : null,
        });
      }
      cursor = data.meta?.next_cursor ?? null;
      if (!cursor) break;
      if (page === maxPages - 1) truncated = true;
    }
    return { value: { events, truncated }, provenance: this.prov(label, poolAddress, firstFetchedAt) };
  }
}

export const coingecko = new CoinGeckoClient();
