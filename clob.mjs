// Precios reales: mejor ask de la CLOB de Polymarket para cada token SÍ / NO.
import https from "node:https";

const UA = "Mozilla/5.0 (compatible; Radar98/1.0)";
export const GAMMA_QUERY = "limit=200&active=true&closed=false";
const CHUNK = 100; // tokens por petición a /books

function httpsJson({ hostname, path, method = "GET", body }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const headers = { "User-Agent": UA, Accept: "application/json" };
    if (payload != null) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = Buffer.byteLength(payload); }
    const req = https.request({ hostname, path, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        if ((res.statusCode || 0) >= 400) return reject(new Error(`${hostname} ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error(`${hostname} timeout`)));
    req.on("error", reject);
    if (payload != null) req.write(payload);
    req.end();
  });
}

export const fetchGamma = (host = "gamma-api.polymarket.com") => httpsJson({ hostname: host, path: `/markets?${GAMMA_QUERY}` });
export const postBooks = (tokenIds, host = "clob.polymarket.com") =>
  httpsJson({ hostname: host, path: "/books", method: "POST", body: tokenIds.map((t) => ({ token_id: t })) });

function jsonArray(v) {
  try { const a = typeof v === "string" ? JSON.parse(v) : v; return Array.isArray(a) ? a : null; } catch { return null; }
}

// Mercados de Gamma con dos tokens (SÍ, NO). outcomePrices NO se usa como precio.
export function candidatesFromGamma(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const m of raw) {
    const ids = jsonArray(m.clobTokenIds);
    if (!ids || ids.length < 2 || !ids[0] || !ids[1]) continue;
    out.push({
      id: String(m.id),
      question: m.question || "",
      slug: m.slug || "",
      category: m.category || "General",
      eventSlug: m.eventSlug || "",
      event: m.events?.[0]?.title || m.eventSlug || "Evento",
      yesToken: String(ids[0]),
      noToken: String(ids[1]),
      version: m.version ? String(m.version) : null, // "v2" = Polymarket Protocol V2 (el ejecutor no lo soporta)
    });
  }
  return out;
}

// Mejor ask = precio mínimo de la lista de asks. Devuelve Map(asset_id -> precio).
export function bestAsks(books) {
  const map = new Map();
  if (!Array.isArray(books)) return map;
  for (const b of books) {
    if (!b || !b.asset_id || !Array.isArray(b.asks)) continue;
    let best = Infinity;
    for (const a of b.asks) { const p = Number(a?.price); if (Number.isFinite(p) && p > 0 && p < best) best = p; }
    if (best !== Infinity) map.set(String(b.asset_id), best);
  }
  return map;
}

// Metadatos públicos del libro que necesita el ejecutor: mejor ask, tamaño disponible en ese ask, tick, tamaño
// mínimo, neg_risk y versión. Devuelve Map(asset_id -> info). Solo datos públicos de /books.
export function bookInfo(books) {
  const map = new Map();
  if (!Array.isArray(books)) return map;
  for (const b of books) {
    if (!b || !b.asset_id || !Array.isArray(b.asks)) continue;
    let best = Infinity, size = 0;
    for (const a of b.asks) {
      const p = Number(a?.price), s = Number(a?.size);
      if (!Number.isFinite(p) || p <= 0) continue;
      if (p < best) { best = p; size = Number.isFinite(s) ? s : 0; }
      else if (p === best && Number.isFinite(s)) size += s;
    }
    if (best === Infinity) continue;
    const tick = Number(b.tick_size), min = Number(b.min_order_size);
    map.set(String(b.asset_id), {
      ask: best, askSize: size,
      tickSize: Number.isFinite(tick) && tick > 0 ? tick : null,
      minOrderSize: Number.isFinite(min) && min >= 0 ? min : null,
      negRisk: b.neg_risk === true,
      version: b.version ? String(b.version) : null,
    });
  }
  return map;
}

// Une candidatos con asks; descarta lo que no tenga libro/ask o precios inválidos.
export function priceCandidates(cands, asks, now = Date.now(), info = null) {
  const out = [];
  for (const c of cands) {
    const yes = asks.get(c.yesToken), no = asks.get(c.noToken);
    if (yes == null || no == null) continue;
    if (yes <= 0 || no <= 0 || yes >= 1 || no >= 1) continue;
    const sum = yes + no;
    out.push({
      id: c.id, question: c.question, event: c.event, category: c.category,
      yesAsk: yes, noAsk: no, sum, margin: (1 - sum) * 100,
      url: `https://polymarket.com/event/${c.eventSlug || c.slug}`, updatedAt: now,
      // Para el ejecutor (datos públicos): ids de token y metadatos del libro de cada pata.
      yesToken: c.yesToken, noToken: c.noToken, version: c.version ?? null,
      yesBook: info?.get(c.yesToken) ?? null, noBook: info?.get(c.noToken) ?? null,
    });
  }
  return out;
}

async function fetchAsks(cands, { clobHost, postBooksFn = postBooks } = {}) {
  const tokens = cands.flatMap((c) => [c.yesToken, c.noToken]);
  const chunks = [];
  for (let i = 0; i < tokens.length; i += CHUNK) chunks.push(tokens.slice(i, i + CHUNK));
  const asks = new Map();
  const info = new Map();
  let failed = 0;
  const requestedAt = Date.now();
  // 4 peticiones en paralelo como máximo
  for (let i = 0; i < chunks.length; i += 4) {
    const res = await Promise.allSettled(chunks.slice(i, i + 4).map((c) => postBooksFn(c, clobHost)));
    for (const r of res) { if (r.status === "fulfilled") { for (const [k, v] of bestAsks(r.value)) asks.set(k, v); for (const [k, v] of bookInfo(r.value)) info.set(k, v); } else failed++; }
  }
  const receivedAt = Date.now();
  if (chunks.length && failed === chunks.length) throw new Error("CLOB /books falló en todas las peticiones");
  return { asks, info, requests: chunks.length, failed, requestedAt, receivedAt };
}

export async function fetchPricedMarkets({ gammaHost, clobHost, fetchGammaFn = fetchGamma, postBooksFn = postBooks } = {}) {
  const cands = candidatesFromGamma(await fetchGammaFn(gammaHost));
  const a = await fetchAsks(cands, { clobHost, postBooksFn });
  const markets = priceCandidates(cands, a.asks, a.receivedAt, a.info);
  return { markets, requestedAt: a.requestedAt, receivedAt: a.receivedAt,
    stats: { gamma: cands.length, priced: markets.length, booksRequests: a.requests, booksFailed: a.failed } };
}

// Lector para el rastreador: la lista de mercados (Gamma) se renueva cada gammaTtlMs, pero los libros de
// la CLOB se piden frescos en cada llamada (sin la caché de 10 s). Una sola llamada en vuelo a la vez.
export function createFreshReader({ gammaHost, clobHost, gammaTtlMs = 60000, fetchGammaFn = fetchGamma, postBooksFn = postBooks } = {}) {
  let cands = null, candsAt = 0, pending = null;
  const read = async () => {
    if (!cands || Date.now() - candsAt >= gammaTtlMs) {
      try { cands = candidatesFromGamma(await fetchGammaFn(gammaHost)); candsAt = Date.now(); }
      catch (e) { if (!cands) throw e; } // si Gamma falla, se sigue con la lista anterior
    }
    const a = await fetchAsks(cands, { clobHost, postBooksFn });
    const markets = priceCandidates(cands, a.asks, a.receivedAt, a.info);
    return { markets, requestedAt: a.requestedAt, receivedAt: a.receivedAt,
      stats: { gamma: cands.length, priced: markets.length, booksRequests: a.requests, booksFailed: a.failed } };
  };
  return () => {
    if (pending) return pending;
    pending = read().finally(() => { pending = null; });
    return pending;
  };
}

// Caché corta para que el navegador no dispare peticiones de más. Si el rastreador publicó una lectura
// fresca con setLatestReading(), se usa esa.
let cache = { at: 0, value: null, pending: null };
export function setLatestReading(value, at = Date.now()) { cache = { ...cache, at, value }; }
export function getPricedMarketsCached(opts = {}, ttlMs = 10000) {
  const now = Date.now();
  if (cache.value && now - cache.at < ttlMs) return Promise.resolve(cache.value);
  if (cache.pending) return cache.pending;
  cache.pending = fetchPricedMarkets(opts)
    .then((v) => { cache = { at: Date.now(), value: v, pending: null }; return v; })
    .catch((e) => { cache.pending = null; throw e; });
  return cache.pending;
}
