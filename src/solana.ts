// RugScout — the ONE module that talks to Solana RPC.
// Read-only. Single Connection, env SOLANA_RPC_URL, default public mainnet-beta.
// This is the independent truth that cross-checks CoinGecko's aggregated data:
// mint/freeze authority, total supply and holder concentration come from the
// chain itself, not from an aggregator (CoinGecko marks its holder data Beta).
//
// Traps handled (research 03 §5):
//  - getParsedAccountInfo is a web3.js method name, NOT a raw JSON-RPC method
//    (raw is getAccountInfo + encoding jsonParsed; calling the web3.js name
//    raw returns -32601 Method not found — verified live 2026-12-04).
//  - Token-2022 jsonParsed can fail on unknown extensions: data comes back as a
//    base64 string. That is flagged "unparsed", NEVER read as "authority revoked".
//  - getTokenLargestAccounts returns TOKEN ACCOUNTS, not wallets: pool and
//    bonding-curve accounts must be excluded before computing concentration,
//    or a healthy token looks "90% held by 1 wallet" (its own pool).
//  - Supply/balances use BigInt / uiAmountString — never JS floats.
import { Connection, PublicKey } from "@solana/web3.js";
import { config } from "./config.js";

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface RpcMintCheck {
  mint: string;
  fetchedAt: string;
  program: "spl-token" | "token-2022" | "unknown";
  parsed: boolean; // false = Token-2022 extensions could not be parsed (base64 fallback)
  mintAuthority: string | null; // null = revoked (good); string = live authority address
  freezeAuthority: string | null;
  decimals: number | null;
  supplyRaw: string | null; // integer string, never a float
  supplyUi: string | null;
  /** Top-10 share in basis points AFTER excluding pool/bonding-curve accounts. null if uncomputable. */
  top10ShareBps: number | null;
  top10Accounts: Array<{ tokenAccount: string; owner: string | null; amountRaw: string; excludedAsPool: boolean }>;
  excludedPoolAccounts: string[];
  /** Non-fatal per-call failure, e.g. getTokenLargestAccounts throttled (429). */
  largestError: string | null;
  error: string | null;
}

let connection: Connection | null = null;
export function getConnection(): Connection {
  if (!connection) connection = new Connection(config.solanaRpcUrl, "confirmed");
  return connection;
}

// getTokenLargestAccounts is hard-429 on the public node AND web3.js retries
// every 429 four times (500ms+1s+2s+4s ≈ 7.5s per candidate). Call it raw,
// single-attempt, no retry: on failure the scorer falls back to CoinGecko's
// holder distribution (Beta) instead of burning the cycle in retries.
async function fetchLargestAccountsRaw(
  mint: string,
): Promise<Array<{ address: string; amount: string }>> {
  const res = await fetch(config.solanaRpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenLargestAccounts", params: [mint] }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = (await res.json()) as { error?: { code: number; message: string }; result?: { value?: Array<{ address: string; amount: string }> } };
  if (j.error) throw new Error(`RPC ${j.error.code}: ${j.error.message}`);
  return (j.result?.value ?? []).map((a) => ({ address: a.address, amount: a.amount }));
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let lastRpcAt = 0;
async function pace(minGapMs = 350): Promise<void> {
  const now = Date.now();
  const wait = lastRpcAt + minGapMs - now;
  if (wait > 0) await sleep(wait);
  lastRpcAt = Date.now();
}

// One extra attempt after a 3s pause when a web3.js call throws (usually a
// 429 from the public node). web3.js already retries internally, so this is
// a single cheap rescue, not a retry loop — it exists because a throttled
// getParsedAccountInfo is what stranded 13 tokens at NEEDS_REVIEW in M0.
async function withOneRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.warn(`[solana] ${label} failed once (${(err as Error).message}) — one retry after 3s.`);
    await sleep(3000);
    return await fn();
  }
}

/** Verify one mint against the chain. `poolAccounts` = pool/bonding-curve token
 *  accounts to exclude from the concentration math (their addresses come from
 *  the discovery step: the pool address itself + its token accounts). */
export async function verifyMint(mint: string, poolAccounts: string[] = []): Promise<RpcMintCheck> {
  const conn = getConnection();
  const fetchedAt = new Date().toISOString();
  const out: RpcMintCheck = {
    mint,
    fetchedAt,
    program: "unknown",
    parsed: false,
    mintAuthority: null,
    freezeAuthority: null,
    decimals: null,
    supplyRaw: null,
    supplyUi: null,
    top10ShareBps: null,
    top10Accounts: [],
    excludedPoolAccounts: [],
    largestError: null,
    error: null,
  };
  try {
    const mintKey = new PublicKey(mint);
    // Sequential + paced: parallel calls per candidate triggered the
    // public-RPC 429 storm. One candidate costs ~4 paced calls.
    // Each call is individually guarded: one throttled method must not kill
    // the whole check (verified live 2026-12-04: getTokenLargestAccounts is
    // hard-429 on the public node while getAccountInfo/getTokenSupply work).
    await pace();
    let parsedInfo: Awaited<ReturnType<typeof conn.getParsedAccountInfo>> | null = null;
    try {
      parsedInfo = await withOneRetry("getParsedAccountInfo", () => conn.getParsedAccountInfo(mintKey));
    } catch (err) {
      out.error = `getParsedAccountInfo failed: ${(err as Error).message}`;
    }
    await pace();
    let supply: Awaited<ReturnType<typeof conn.getTokenSupply>> | null = null;
    try {
      supply = await withOneRetry("getTokenSupply", () => conn.getTokenSupply(mintKey));
    } catch (err) {
      out.error = [out.error, `getTokenSupply failed: ${(err as Error).message}`].filter(Boolean).join("; ");
    }
    await pace();
    let largest: Array<{ address: string; amount: string }> | null = null;
    try {
      largest = await fetchLargestAccountsRaw(mint);
    } catch (err) {
      // Degrade gracefully: concentration falls back to CoinGecko's
      // holders.distribution_percentage (Beta) in score.ts; authorities and
      // supply above still stand. Do NOT fail the whole verification.
      out.largestError = `getTokenLargestAccounts unavailable (RPC throttled): ${(err as Error).message}`;
    }

    if (!parsedInfo?.value) {
      if (!out.error) out.error = "mint account not found on-chain (value null)";
      return out;
    }
    const owner = parsedInfo.value.owner?.toBase58() ?? null;
    out.program =
      owner === TOKEN_2022_PROGRAM_ID ? "token-2022" : owner === TOKEN_PROGRAM_ID ? "spl-token" : "unknown";

    const data = parsedInfo.value.data;
    if (data && typeof data === "object" && "parsed" in data) {
      const info = (data as { parsed: { info: Record<string, unknown> } }).parsed.info;
      out.parsed = true;
      out.mintAuthority = (info.mintAuthority as string | null) ?? null;
      out.freezeAuthority = (info.freezeAuthority as string | null) ?? null;
      out.decimals = (info.decimals as number | null) ?? null;
    } else {
      // Token-2022 with unparsable extensions (base64 string) or empty account.
      // Do NOT infer anything about authorities from unparsed data.
      out.parsed = false;
      out.error = "mint account data could not be parsed (Token-2022 extensions?) — authorities unknown, manual review required";
    }

    if (supply) {
      out.supplyRaw = supply.value.amount;
      out.supplyUi = supply.value.uiAmountString ?? null;
    }

    if (largest && supply) {
      // Resolve token-account -> owner wallet in ONE batch call (max 100).
      const topAccounts = largest.slice(0, 10);
      await pace();
      let owners: Array<{ data?: unknown } | null> = [];
      try {
        owners = (await conn.getMultipleParsedAccounts(topAccounts.map((a) => new PublicKey(a.address)))).value;
      } catch (err) {
        out.largestError = `owner resolution failed: ${(err as Error).message}`;
      }
      const exclude = new Set(poolAccounts);
      let includedSum = 0n;
      let total = 0n;
      try {
        total = BigInt(supply.value.amount);
      } catch {
        total = 0n;
      }
      out.top10Accounts = topAccounts.map((a, i) => {
        const parsed = owners[i]?.data;
        let ownerAddr: string | null = null;
        if (parsed && typeof parsed === "object" && "parsed" in parsed) {
          ownerAddr = ((parsed as { parsed: { info: { owner?: string } } }).parsed.info.owner as string) ?? null;
        }
        const isPool = exclude.has(a.address) || (ownerAddr !== null && exclude.has(ownerAddr));
        if (isPool) out.excludedPoolAccounts.push(a.address);
        else {
          try {
            includedSum += BigInt(a.amount);
          } catch {
            /* ignore malformed amount */
          }
        }
        return { tokenAccount: a.address, owner: ownerAddr, amountRaw: a.amount, excludedAsPool: isPool };
      });
      if (total > 0n) out.top10ShareBps = Number((includedSum * 10000n) / total);
    }
    return out;
  } catch (err) {
    out.error = `Solana RPC error: ${(err as Error).message}`;
    return out;
  }
}
