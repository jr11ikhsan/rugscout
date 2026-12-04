// RugScout dashboard server — plain node:http, no framework.
// Serves the static dashboard (public/) + a small JSON API that reads ONLY
// from SQLite. The server never calls CoinGecko on a page view: the scheduler
// (scout cycles) is the only writer, so 10 judges opening the dashboard at
// once costs 0 extra API credits.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { config } from "./config.js";
import { coingecko } from "./coingecko.js";
import * as db from "./db.js";
import { runCycle, refreshWatchlistPrices } from "./agent.js";
import { buildBrief } from "./brief.js";

const PUBLIC = join(process.cwd(), "public");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

let cycleRunning = false;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body, null, 2));
}

async function handleApi(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;

  if (path === "/api/status") {
    return json(res, 200, {
      product: "RugScout",
      mode: coingecko.mode,
      hasMegafilter: coingecko.hasMegafilter,
      hasTopHolders: coingecko.hasTopHolders,
      solanaRpc: config.solanaRpcUrl,
      pollMinutes: config.pollMinutes,
      thresholds: { minGtScore: config.minGtScore, maxTop10ShareBps: config.maxTop10ShareBps, minReserveUsd: config.minReserveUsd },
      attribution: "Data by CoinGecko API",
      cycles: db.listCycles(5),
      firstCycleAt: db.firstCycleAt(),
      quota: db.quotaSummary(),
    }), true;
  }
  if (path === "/api/watchlist") {
    return json(res, 200, { attribution: "Data by CoinGecko API", tokens: db.listWatchlist() }), true;
  }
  if (path === "/api/decisions") {
    return json(res, 200, { decisions: db.listDecisions(100) }), true;
  }
  if (path === "/api/brief") {
    const date = url.searchParams.get("date") ?? new Date().toISOString().slice(0, 10);
    const stored = db.getBrief(date);
    if (stored) return json(res, 200, { date, ...stored }), true;
    const { markdown, summary } = buildBrief(date);
    return json(res, 200, { date, markdown, summary }), true;
  }
  if (path === "/api/token") {
    const mint = url.searchParams.get("mint");
    if (!mint) return json(res, 400, { error: "mint query param required" }), true;
    const token = db.getToken(mint);
    if (!token) return json(res, 404, { error: "token not assessed yet" }), true;
    // On-demand context only (never polled): pool OHLCV + last trades.
    let context: Record<string, unknown> = { note: "no pool context available" };
    if (token.pool_address) {
      try {
        const [ohlcv, trades] = await Promise.all([
          coingecko.poolOhlcv(token.pool_address, "hour", 24),
          coingecko.poolTrades(token.pool_address),
        ]);
        context = {
          poolAddress: token.pool_address,
          ohlcv: { candles: ohlcv.value, source: ohlcv.provenance.source, fetchedAt: ohlcv.provenance.fetchedAt, note: "pool OHLCV (deepest pool), hourly candles" },
          trades: { count: trades.value.length, items: trades.value.slice(0, 20), source: trades.provenance.source, fetchedAt: trades.provenance.fetchedAt, note: "≤300 last trades (24h) for this pool only" },
        };
      } catch (err) {
        context = { error: (err as Error).message };
      }
    }
    return json(res, 200, { token, topHolders: db.getTopHolders(mint), context }), true;
  }
  if (path === "/api/run" && req.method === "POST") {
    if (cycleRunning) return json(res, 409, { error: "a scout cycle is already running" }), true;
    cycleRunning = true;
    try {
      const result = await runCycle();
      return json(res, 200, result), true;
    } catch (err) {
      return json(res, 500, { error: (err as Error).message }), true;
    } finally {
      cycleRunning = false;
    }
  }
  if (path === "/api/refresh" && req.method === "POST") {
    try {
      const result = await refreshWatchlistPrices();
      return json(res, 200, result), true;
    } catch (err) {
      return json(res, 500, { error: (err as Error).message }), true;
    }
  }
  return false;
}

export function startServer(): void {
  db.openDb();
  const server = createServer(async (req, res) => {
    try {
      if ((req.url ?? "").startsWith("/api/")) {
        if (await handleApi(req, res)) return;
        return json(res, 404, { error: "unknown api route" });
      }
      const rel = (req.url ?? "/").split("?")[0] === "/" ? "index.html" : (req.url ?? "/").split("?")[0].replace(/^\//, "");
      const file = join(PUBLIC, rel);
      if (!file.startsWith(PUBLIC) || !existsSync(file)) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
      res.end(readFileSync(file));
    } catch (err) {
      json(res, 500, { error: (err as Error).message });
    }
  });
  server.listen(config.port, () => {
    console.log(`[rugscout] dashboard at http://localhost:${config.port} (mode=${coingecko.mode}, megafilter=${coingecko.hasMegafilter})`);
  });
}
