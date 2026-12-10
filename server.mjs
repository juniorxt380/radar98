import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, getHistory, startTracker, DEFAULT_TRACK_INTERVAL_MS } from "./gaps.mjs";
import { getPricedMarketsCached, createFreshReader, setLatestReading } from "./clob.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, "dist");
const port = Number(process.env.PORT || 5173);
const gammaHost = process.env.GAMMA_HOST || "gamma-api.polymarket.com";
const clobHost = process.env.CLOB_HOST || "clob.polymarket.com";
// Intervalo del rastreador de historial (ms). Por defecto 2000; mínimo 500 para no saturar la CLOB.
const envInterval = Number(process.env.TRACK_INTERVAL_MS);
const trackIntervalMs = Math.max(500, Number.isFinite(envInterval) && envInterval > 0 ? envInterval : DEFAULT_TRACK_INTERVAL_MS);
const envGammaTtl = Number(process.env.GAMMA_TTL_MS);
const gammaTtlMs = Number.isFinite(envGammaTtl) && envGammaTtl > 0 ? envGammaTtl : 60000;

// Si no hay DATABASE_PATH: /data/radar98.sqlite cuando /data existe y se puede escribir; si no, data/ junto al servidor.
function defaultDbPath() {
  try {
    if (fs.statSync("/data").isDirectory()) { fs.accessSync("/data", fs.constants.W_OK); return "/data/radar98.sqlite"; }
  } catch {}
  return path.join(root, "data", "radar98.sqlite");
}
const dbPath = process.env.DATABASE_PATH || defaultDbPath();
const db = openDb(dbPath);
console.log(`Historial SQLite: ${dbPath}`);

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".woff2": "font/woff2",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

function proxyGamma(req, res) {
  const incoming = new URL(req.url || "/", "http://localhost");
  const targetPath = incoming.pathname.replace(/^\/gamma/, "") + incoming.search;
  const upstream = https.request(
    {
      hostname: gammaHost,
      path: targetPath || "/",
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; Radar98/1.0)",
        Accept: "application/json",
      },
    },
    (up) => {
      const chunks = [];
      up.on("data", (c) => chunks.push(c));
      up.on("end", () => {
        const body = Buffer.concat(chunks);
        send(res, up.statusCode || 502, body, {
          "Content-Type": up.headers["content-type"] || "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
      });
    },
  );
  upstream.setTimeout(20000, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", (err) => {
    send(res, 502, JSON.stringify({ error: "proxy_failed", detail: String(err.message || err) }), {
      "Content-Type": "application/json; charset=utf-8",
    });
  });
  upstream.end();
}

function safeFile(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const rel = decoded === "/" ? "/index.html" : decoded;
  const file = path.normalize(path.join(dist, rel));
  if (!file.startsWith(dist)) return null;
  return file;
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (url === "/api/markets" || url.startsWith("/api/markets?")) {
    getPricedMarketsCached({ gammaHost, clobHost })
      .then((v) => send(res, 200, JSON.stringify({ markets: v.markets, stats: v.stats, source: "clob-best-ask", generatedAt: Date.now() }), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }))
      .catch((err) => send(res, 502, JSON.stringify({ error: "markets_failed", detail: String(err.message || err) }), { "Content-Type": "application/json; charset=utf-8" }));
    return;
  }
  if (url === "/api/history" || url.startsWith("/api/history?")) {
    try {
      send(res, 200, JSON.stringify({ ...getHistory(db, Date.now(), 1000, { intervalMs: trackIntervalMs }), tracker: trackerInfo() }), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    } catch (err) {
      send(res, 500, JSON.stringify({ error: "history_failed", detail: String(err.message || err) }), { "Content-Type": "application/json; charset=utf-8" });
    }
    return;
  }
  if (url === "/gamma" || url.startsWith("/gamma/") || url.startsWith("/gamma?")) {
    proxyGamma(req, res);
    return;
  }
  const file = safeFile(url);
  if (!file) {
    send(res, 400, "Bad request");
    return;
  }
  fs.stat(file, (err, st) => {
    const target = !err && st.isFile() ? file : path.join(dist, "index.html");
    fs.readFile(target, (readErr, data) => {
      if (readErr) {
        send(res, 404, "Not found");
        return;
      }
      send(res, 200, data, { "Content-Type": mime[path.extname(target)] || "application/octet-stream" });
    });
  });
});

// El rastreador lee asks frescos de la CLOB (sin la caché de 10 s) cada trackIntervalMs y comparte la lectura
// con /api/markets, así el navegador no genera peticiones extra.
const trackerEnabled = process.env.DISABLE_TRACKER !== "1";
const stopTracker = trackerEnabled
  ? startTracker(db, { getMarkets: createFreshReader({ gammaHost, clobHost, gammaTtlMs }), intervalMs: trackIntervalMs, onTick: (v) => setLatestReading(v) })
  : Object.assign(() => {}, { state: null });
function trackerInfo() {
  const st = stopTracker.state;
  return { enabled: trackerEnabled, intervalMs: trackIntervalMs, gammaTtlMs, ticks: st?.ticks ?? 0, lastTickAt: st?.lastTickAt ?? null, lastDurationMs: st?.lastDurationMs ?? null, lastError: st?.lastError ?? null };
}
console.log(`Rastreador de historial: ${trackerEnabled ? `cada ${trackIntervalMs} ms (lista de Gamma cada ${gammaTtlMs} ms)` : "desactivado"}`);

server.listen(port, "0.0.0.0", () => {
  console.log(`Radar 98 listening on ${port}`);
});

function shutdown() {
  stopTracker();
  server.close();
  try { db.close(); } catch {}
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
