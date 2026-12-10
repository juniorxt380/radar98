import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHistory, startTracker, DEFAULT_TRACK_INTERVAL_MS } from "./gaps.mjs";
import { getPricedMarketsCached, createFreshReader, setLatestReading } from "./clob.mjs";
import { processReadings, getSimulations, getSimulationSettings, setSimulationSettings } from "./simulation.mjs";
import { createExecutor } from "./executor.mjs";
import { openStorage, publicStorage } from "./storage.mjs";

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

// Base (ver storage.mjs): TURSO_URL + TURSO_AUTH_TOKEN → Turso; si Turso no responde al arrancar → SQLite EN MEMORIA
// con log claro; sin TURSO_URL → DATABASE_PATH, /data/radar98.sqlite si hay volumen, o memoria. El esquema completo se
// crea/migra al arrancar.
const opened = await openStorage();
const db = opened.db;
const storageState = opened.storage;
// Objeto que devuelve la API (sin token ni URL completa); se recalcula en cada respuesta por el estado de salud.
const storageView = () => publicStorage(storageState);
// Ejecutor (modo de prueba): apagado por defecto. Solo publica órdenes con LIVE_EXECUTION=1 y credenciales en
// variables de entorno; si no, registra intentos "dry-run" o "bloqueado" sin red. Ver executor.mjs y README.
const executor = await createExecutor({ db });
{
  const pc = executor.publicConfig();
  console.log(`Ejecutor: ${pc.mode} · umbral < ${pc.threshold} · tope ${pc.maxStakeUsd} USD/operación · pérdida máx. ${pc.maxLossUsd} USD` +
    (pc.missingCredentials.length ? ` · faltan: ${pc.missingCredentials.join(", ")}` : " · credenciales presentes (valores no se muestran)"));
}
console.log(storageState.mode === "turso" ? `Base: Turso ${storageState.url}` : `SQLite: ${storageState.path === ":memory:" ? "EN MEMORIA (se pierde al reiniciar)" : storageState.path} [${storageState.source}]`);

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
    getHistory(db, Date.now(), 1000, { intervalMs: trackIntervalMs })
      .then((h) => send(res, 200, JSON.stringify({ ...h, tracker: trackerInfo(), storage: storageView() }), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }))
      .catch((err) => send(res, 500, JSON.stringify({ error: "history_failed", detail: String(err.message || err), storage: storageView() }), { "Content-Type": "application/json; charset=utf-8" }));
    return;
  }
  if (url === "/api/simulations" || url.startsWith("/api/simulations?")) {
    getSimulations(db)
      .then((v) => send(res, 200, JSON.stringify({ ...v, storage: storageView() }), { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }))
      .catch((err) => send(res, 500, JSON.stringify({ error: "simulations_failed", detail: String(err.message || err), storage: storageView() }), { "Content-Type": "application/json; charset=utf-8" }));
    return;
  }
  if (url === "/api/executor" || url.startsWith("/api/executor?")) {
    // Solo lectura: estado del ejecutor, kill switch e intentos. No hay ningún endpoint para activarlo.
    const json = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    if (req.method !== "GET") { send(res, 405, JSON.stringify({ error: "method_not_allowed" }), { ...json, Allow: "GET" }); return; }
    executor.view()
      .then((v) => send(res, 200, JSON.stringify({ ...v, storage: storageView() }), json))
      .catch((err) => send(res, 500, JSON.stringify({ error: "executor_failed", detail: String(err.message || err), storage: storageView() }), json));
    return;
  }
  if (url === "/api/simulation-settings" || url.startsWith("/api/simulation-settings?")) {
    const json = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
    if (req.method === "GET") {
      getSimulationSettings(db)
        .then((settings) => send(res, 200, JSON.stringify({ settings, storage: storageView() }), json))
        .catch((err) => send(res, 500, JSON.stringify({ error: "settings_failed", detail: String(err.message || err) }), json));
      return;
    }
    if (req.method === "POST") {
      // Solo application/json (un formulario cruzado de otro sitio no puede enviarlo sin preflight CORS).
      if (!String(req.headers["content-type"] || "").toLowerCase().startsWith("application/json")) { send(res, 415, JSON.stringify({ error: "content_type", detail: "usa application/json" }), json); return; }
      const chunks = []; let size = 0, tooBig = false;
      req.on("data", (c) => { size += c.length; if (size > 4096) tooBig = true; else chunks.push(c); });
      req.on("end", () => {
        if (tooBig) { send(res, 413, JSON.stringify({ error: "too_large" }), json); return; }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { send(res, 400, JSON.stringify({ error: "bad_json" }), json); return; }
        if (!body || typeof body !== "object" || Array.isArray(body)) { send(res, 400, JSON.stringify({ error: "bad_body" }), json); return; }
        setSimulationSettings(db, body)
          .then((r) => send(res, r.ok ? 200 : 400, JSON.stringify(r.ok ? { settings: r.settings, storage: storageView() } : { error: "invalid", details: r.errors, settings: r.settings }), json))
          .catch((err) => send(res, 500, JSON.stringify({ error: "settings_failed", detail: String(err.message || err) }), json));
      });
      return;
    }
    send(res, 405, JSON.stringify({ error: "method_not_allowed" }), { ...json, Allow: "GET, POST" });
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
  ? startTracker(db, { getMarkets: createFreshReader({ gammaHost, clobHost, gammaTtlMs }), intervalMs: trackIntervalMs, onTick: async (v, at, receivedAt) => {
      setLatestReading(v);
      // Simulación de ejecución: solo cálculo y registro sobre la lectura ya obtenida (sin órdenes). Se espera antes de
      // la siguiente lectura para que no haya dos simulaciones a la vez.
      try { await processReadings(db, v.markets, { readingAt: at, detectedAt: receivedAt }); } catch (e) { console.error("[simulación] falló:", e.message || e); }
      // Ejecutor: dry-run por defecto; asíncrono y sin solaparse (si sigue ocupado, se salta esta lectura).
      executor.processReadings(v.markets, { readingAt: at, detectedAt: receivedAt }).catch((e) => console.error("[ejecutor] falló:", e.message || e));
    } })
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
  Promise.resolve(db.close()).catch(() => {}).finally(() => process.exit(0));
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
