// Simulación de ejecución automática del arbitraje mint/merge de Polymarket.
//
// PURO CÁLCULO Y REGISTRO: este módulo NO firma órdenes, NO usa wallets ni llaves y NO hace ninguna petición
// de red (ni a la CLOB ni a nada). Solo recibe las lecturas que el rastreador ya obtuvo, calcula y escribe en la
// base (Turso o SQLite local, interfaz asíncrona de db.mjs). La única red posible es la de la propia base (Turso).
import { median } from "./gaps.mjs";

// Tasa de comisión (fee rate) = 0.02. La comisión por pata es feeRate * p * (1 - p) * tokens, la misma fórmula
// que ya usa src/lib/simulator.ts (p = ask de esa pata).
export const FEE_RATE = 0.02;
export const DEFAULT_SIM_THRESHOLD = 0.96;
export const DEFAULT_SIM_BUDGET = 100;
export const MAX_SIM_BUDGET = 1_000_000;
// Demora artificial entre cálculo y "envío": NO hay ninguna. Es 0 ms. La latencia medida es solo la del proceso.
export const SIMULATED_DELAY_MS = 0;
const LIST_LIMIT = 200;

export const DEFAULT_SETTINGS = Object.freeze({ enabled: false, threshold: DEFAULT_SIM_THRESHOLD, maxStake: DEFAULT_SIM_BUDGET });

// ---------- cálculo ----------

// Arbitraje de dos lados: misma cantidad q de tokens SÍ y NO para que al unir (merge) cada par devuelva 1 USDC.
//   q = B / (yesAsk + noAsk);  stakeSí = q * yesAsk;  stakeNo = q * noAsk;  (stakeSí + stakeNo = B)
//   ganancia bruta = q * 1 - B;  comisión = feeRate * yesAsk * (1 - yesAsk) * q + feeRate * noAsk * (1 - noAsk) * q
//   ganancia neta = q - (stakeSí + stakeNo) - comisión
export function computeTwoSidedStake({ yesAsk, noAsk, budget = DEFAULT_SIM_BUDGET, feeRate = FEE_RATE }) {
  if (![yesAsk, noAsk, budget, feeRate].every(Number.isFinite) || yesAsk <= 0 || noAsk <= 0 || yesAsk >= 1 || noAsk >= 1 || budget <= 0 || feeRate < 0) {
    throw new Error("computeTwoSidedStake: entradas inválidas");
  }
  const sum = yesAsk + noAsk;
  const tokens = budget / sum;
  const stakeYes = tokens * yesAsk;
  const stakeNo = tokens * noAsk;
  const cost = stakeYes + stakeNo;
  const feeYes = feeRate * yesAsk * (1 - yesAsk) * tokens;
  const feeNo = feeRate * noAsk * (1 - noAsk) * tokens;
  const fee = feeYes + feeNo;
  const grossProfit = tokens * 1 - cost;
  const netProfit = grossProfit - fee;
  return { sum, tokens, stakeYes, stakeNo, cost, feeYes, feeNo, fee, grossProfit, netProfit, profitable: netProfit > 0, feeRate, budget };
}

// ---------- base de datos ----------

export async function migrateSimulation(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS simulation_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS execution_simulations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market_id TEXT NOT NULL,
      event TEXT NOT NULL,
      market TEXT NOT NULL,
      yes_ask REAL NOT NULL,
      no_ask REAL NOT NULL,
      sum REAL NOT NULL,              -- suma de asks detectada
      threshold REAL NOT NULL,        -- umbral de simulación vigente al detectar
      budget REAL NOT NULL,           -- presupuesto total B
      tokens REAL NOT NULL,           -- q: tokens SÍ = tokens NO
      stake_yes REAL NOT NULL,
      stake_no REAL NOT NULL,
      gross_profit REAL NOT NULL,
      fee_rate REAL NOT NULL,
      fee REAL NOT NULL,
      net_profit REAL NOT NULL,
      profitable INTEGER NOT NULL,    -- 1 si la ganancia neta > 0
      reading_at INTEGER NOT NULL,    -- inicio de la lectura de la CLOB (ms)
      detected_at INTEGER NOT NULL,   -- timestamp de detección: llegada de la lectura al escáner (ms)
      calculated_at INTEGER,          -- timestamp de cálculo, después de calcular los stakes (ms)
      sent_at INTEGER,                -- timestamp de "envío simulado", después de registrar el intento (ms)
      latency_ms INTEGER,             -- sent_at - detected_at
      simulated_delay_ms INTEGER NOT NULL DEFAULT 0,
      episode_open INTEGER NOT NULL DEFAULT 1, -- 1 mientras el mercado sigue bajo el umbral (evita duplicados)
      is_test INTEGER NOT NULL DEFAULT 0       -- 1 = dato de prueba inyectado, no es un hueco real
    );
    CREATE INDEX IF NOT EXISTS idx_sim_market ON execution_simulations(market_id, episode_open);
    CREATE INDEX IF NOT EXISTS idx_sim_detected ON execution_simulations(detected_at);
    CREATE INDEX IF NOT EXISTS idx_sim_episode_open ON execution_simulations(market_id) WHERE episode_open = 1;
  `);
  return db;
}

export function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const out = { enabled: base.enabled, threshold: base.threshold, maxStake: base.maxStake };
  const errors = [];
  if (input && "enabled" in input) {
    if (typeof input.enabled === "boolean") out.enabled = input.enabled; else errors.push("enabled debe ser true o false");
  }
  if (input && "threshold" in input) {
    const t = Number(input.threshold);
    if (typeof input.threshold !== "boolean" && input.threshold !== "" && input.threshold != null && Number.isFinite(t) && t > 0 && t <= 1) out.threshold = t;
    else errors.push("threshold debe estar entre 0 (excluido) y 1");
  }
  if (input && "maxStake" in input) {
    const b = Number(input.maxStake);
    if (typeof input.maxStake !== "boolean" && input.maxStake !== "" && input.maxStake != null && Number.isFinite(b) && b > 0 && b <= MAX_SIM_BUDGET) out.maxStake = b;
    else errors.push(`maxStake debe ser > 0 y <= ${MAX_SIM_BUDGET}`);
  }
  return { settings: out, errors };
}

export async function getSimulationSettings(db) {
  const rows = await db.all("SELECT key, value FROM simulation_settings");
  const raw = {};
  for (const r of rows) { try { raw[r.key] = JSON.parse(r.value); } catch {} }
  return normalizeSettings(raw).settings; // valores corruptos o ausentes vuelven al valor por defecto
}

export async function setSimulationSettings(db, patch) {
  const current = await getSimulationSettings(db);
  const { settings, errors } = normalizeSettings(patch, current);
  if (errors.length) return { ok: false, errors, settings: current };
  const up = "INSERT INTO simulation_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
  await db.batch(Object.entries(settings).map(([k, v]) => ({ sql: up, args: [k, JSON.stringify(v)] }))); // todo o nada
  return { ok: true, errors: [], settings };
}

// ---------- detección y registro ----------

// Regla anti-duplicados: UNA simulación por apertura de hueco bajo el umbral de simulación. Mientras el mercado
// siga con suma < umbral no se vuelve a simular; cuando una lectura lo vuelve a poner con suma >= umbral se rearma,
// y la siguiente vez que baje del umbral se simula otra vez. El estado vive en la columna episode_open, así que
// sobrevive a un reinicio si hay disco. Se rearma también con la simulación desactivada.
//
// readings: [{id, event, question, sum, yesAsk, noAsk}] (las mismas lecturas del rastreador).
// opts: { readingAt, detectedAt, now (reloj inyectable para pruebas), isTest, settings }
//
// Para no hacer una consulta por mercado (caro en Turso), los mercados con episodio abierto se leen una vez por
// lectura; el resultado es el mismo que consultar mercado por mercado.
export async function processReadings(db, readings, opts = {}) {
  const now = opts.now ?? Date.now;
  const settings = opts.settings ?? await getSimulationSettings(db);
  const readingAt = opts.readingAt ?? now();
  const detectedAt = opts.detectedAt ?? now();
  const isTest = opts.isTest ? 1 : 0;
  const out = { simulated: [], rearmed: 0, skippedOpen: 0 };

  const openSet = new Set((await db.all("SELECT DISTINCT market_id FROM execution_simulations WHERE episode_open = 1")).map((r) => r.market_id));
  const rearmSql = "UPDATE execution_simulations SET episode_open = 0 WHERE market_id = ? AND episode_open = 1";
  const insertSql = `INSERT INTO execution_simulations (market_id, event, market, yes_ask, no_ask, sum, threshold, budget, tokens,
    stake_yes, stake_no, gross_profit, fee_rate, fee, net_profit, profitable, reading_at, detected_at, calculated_at, simulated_delay_ms, is_test)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const finishSql = "UPDATE execution_simulations SET sent_at = ?, latency_ms = ? WHERE id = ?";

  for (const r of readings) {
    if (!Number.isFinite(r.sum) || !Number.isFinite(r.yesAsk) || !Number.isFinite(r.noAsk)) continue;
    const id = String(r.id);
    if (r.sum >= settings.threshold) {
      if (openSet.has(id)) { out.rearmed += Number((await db.run(rearmSql, [id])).changes); openSet.delete(id); }
      continue;
    }
    if (!settings.enabled) continue;
    if (openSet.has(id)) { out.skippedOpen++; continue; }
    // 1) detección: detectedAt. 2) cálculo del stake. 3) timestamp de cálculo. 4) registro del intento. 5) envío simulado.
    const c = computeTwoSidedStake({ yesAsk: r.yesAsk, noAsk: r.noAsk, budget: settings.maxStake });
    const calculatedAt = now();
    const res = await db.run(insertSql, [id, r.event, r.question, r.yesAsk, r.noAsk, c.sum, settings.threshold, c.budget, c.tokens,
      c.stakeYes, c.stakeNo, c.grossProfit, c.feeRate, c.fee, c.netProfit, c.profitable ? 1 : 0,
      readingAt, detectedAt, calculatedAt, SIMULATED_DELAY_MS, isTest]);
    openSet.add(id);
    const sentAt = now(); // "envío simulado": solo marca el momento en que el intento quedó registrado. Sin red.
    const latencyMs = sentAt - detectedAt;
    await db.run(finishSql, [sentAt, latencyMs, Number(res.lastInsertRowid)]);
    out.simulated.push({ id: Number(res.lastInsertRowid), marketId: id, detectedAt, calculatedAt, sentAt, latencyMs, netProfit: c.netProfit, profitable: c.profitable });
  }
  return out;
}

// ---------- lectura para la API ----------

function rowOut(r) {
  return {
    id: r.id, marketId: r.market_id, event: r.event, market: r.market,
    yesAsk: r.yes_ask, noAsk: r.no_ask, sum: r.sum, threshold: r.threshold, budget: r.budget, tokens: r.tokens,
    stakeYes: r.stake_yes, stakeNo: r.stake_no, grossProfit: r.gross_profit, feeRate: r.fee_rate, fee: r.fee,
    netProfit: r.net_profit, profitable: !!r.profitable,
    readingAt: r.reading_at, detectedAt: r.detected_at, calculatedAt: r.calculated_at, sentAt: r.sent_at,
    calcMs: r.calculated_at != null ? r.calculated_at - r.detected_at : null,
    latencyMs: r.latency_ms, simulatedDelayMs: r.simulated_delay_ms,
    stillBelow: !!r.episode_open, isTest: !!r.is_test,
  };
}

export async function getSimulations(db, limit = LIST_LIMIT) {
  const rows = (await db.all("SELECT * FROM execution_simulations ORDER BY detected_at DESC, id DESC LIMIT ?", [limit])).map(rowOut);
  const all = await db.all("SELECT net_profit, profitable, latency_ms, is_test FROM execution_simulations");
  const settings = await getSimulationSettings(db);
  const lat = all.map((r) => r.latency_ms).filter((x) => x != null);
  const real = all.filter((r) => !r.is_test);
  return {
    settings,
    feeRate: FEE_RATE,
    simulatedDelayMs: SIMULATED_DELAY_MS,
    summary: {
      total: all.length,
      testRows: all.length - real.length,
      profitable: all.filter((r) => r.profitable).length,
      notProfitable: all.filter((r) => !r.profitable).length,
      totalNetProfit: all.reduce((a, r) => a + r.net_profit, 0),
      avgLatencyMs: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : null,
      medianLatencyMs: median(lat),
      maxLatencyMs: lat.length ? Math.max(...lat) : null,
    },
    rows,
    generatedAt: Date.now(),
  };
}
