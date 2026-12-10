// Historial de huecos de arbitraje: detección en servidor + SQLite (node:sqlite).
// Un hueco abre con la primera lectura con suma de asks < 1.00 y cierra con la primera lectura >= 1.00.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const GAP_THRESHOLD = 1.0;
export const DEFAULT_TRACK_INTERVAL_MS = 2000;
export const TZ = "America/Bogota"; // UTC-5 fijo (Colombia no usa horario de verano)

// Criterio de "huecos que duran menos de 30 s de forma consistente".
export const CONCLUSION_RULE = {
  limitSeconds: 30,      // umbral de tiempo de reacción
  minShareUnder: 0.8,    // al menos 80 % de los huecos cerrados por debajo del umbral
  minClosed: 5,          // mínimo de huecos cerrados para considerar el resultado consistente
};

// Columnas agregadas después de la primera versión. Se migran con ALTER TABLE ADD COLUMN (no se pierden filas).
const EXTRA_COLUMNS = [
  ["duration_ms", "INTEGER"],          // closed_at - opened_at, en milisegundos
  ["opened_received_at", "INTEGER"],   // ms en que llegó la respuesta de la CLOB que abrió el hueco
  ["closed_received_at", "INTEGER"],   // ms en que llegó la respuesta de la CLOB que lo cerró
  ["last_seen_at", "INTEGER"],         // última lectura con suma < 1.00 (ms)
  ["last_seen_sum", "REAL"],
  ["prev_sample_at", "INTEGER"],       // lectura anterior a la apertura (suma >= 1.00 o sin lectura), ms
  ["sample_interval_ms", "INTEGER"],   // intervalo de muestreo configurado al abrir
  ["samples", "INTEGER"],              // lecturas con suma < 1.00 dentro del hueco
  ["close_sum", "REAL"],               // suma de la lectura que cerró el hueco
];

export function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gap_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      market_id TEXT NOT NULL,
      event TEXT NOT NULL,
      market TEXT NOT NULL,
      sum REAL NOT NULL,
      margin REAL NOT NULL,
      min_sum REAL NOT NULL,
      opened_at INTEGER NOT NULL,
      closed_at INTEGER,
      duration_seconds INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_gap_open ON gap_history(market_id, closed_at);
  `);
  const have = new Set(db.prepare("PRAGMA table_info(gap_history)").all().map((c) => c.name));
  for (const [name, type] of EXTRA_COLUMNS) if (!have.has(name)) db.exec(`ALTER TABLE gap_history ADD COLUMN ${name} ${type}`);
  // Filas viejas cerradas: duración en ms desde los timestamps guardados.
  db.exec("UPDATE gap_history SET duration_ms = closed_at - opened_at WHERE duration_ms IS NULL AND closed_at IS NOT NULL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS gap_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gap_id INTEGER NOT NULL REFERENCES gap_history(id),
      at INTEGER NOT NULL,           -- inicio de la lectura (ms)
      received_at INTEGER,           -- respuesta de la CLOB recibida (ms)
      sum REAL NOT NULL,
      yes_ask REAL,
      no_ask REAL
    );
    CREATE INDEX IF NOT EXISTS idx_samples_gap ON gap_samples(gap_id, at);
  `);
  return db;
}

export function openDb(file) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  return migrate(db);
}

// Aplica la máquina de estados a una lista de lecturas {id, event, question, sum, yesAsk?, noAsk?}.
// now = instante de la lectura (ms, antes de pedir la CLOB). meta.receivedAt = respuesta recibida (ms).
// meta.prevAt = lectura anterior exitosa (ms). Los mercados que no aparecen conservan su hueco abierto.
export function applyReadings(db, readings, now = Date.now(), meta = {}) {
  const receivedAt = meta.receivedAt ?? now;
  const prevAt = meta.prevAt ?? null;
  const intervalMs = meta.intervalMs ?? null;
  const findOpen = db.prepare("SELECT id, min_sum, opened_at FROM gap_history WHERE market_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1");
  const insert = db.prepare(`INSERT INTO gap_history (market_id, event, market, sum, margin, min_sum, opened_at, opened_received_at,
    last_seen_at, last_seen_sum, prev_sample_at, sample_interval_ms, samples) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
  const seen = db.prepare("UPDATE gap_history SET min_sum = MIN(min_sum, ?), last_seen_at = ?, last_seen_sum = ?, samples = COALESCE(samples, 0) + 1 WHERE id = ?");
  const close = db.prepare("UPDATE gap_history SET closed_at = ?, closed_received_at = ?, duration_ms = ?, duration_seconds = ?, close_sum = ? WHERE id = ?");
  const sample = db.prepare("INSERT INTO gap_samples (gap_id, at, received_at, sum, yes_ask, no_ask) VALUES (?, ?, ?, ?, ?, ?)");
  const stats = { opened: 0, updated: 0, closed: 0 };
  db.exec("BEGIN");
  try {
    for (const r of readings) {
      const open = findOpen.get(String(r.id));
      const below = r.sum < GAP_THRESHOLD;
      if (!open && below) {
        const res = insert.run(String(r.id), r.event, r.question, r.sum, (1 - r.sum) * 100, r.sum, now, receivedAt, now, r.sum, prevAt, intervalMs);
        sample.run(Number(res.lastInsertRowid), now, receivedAt, r.sum, r.yesAsk ?? null, r.noAsk ?? null);
        stats.opened++;
      } else if (open && below) {
        if (r.sum < open.min_sum) stats.updated++;
        seen.run(r.sum, now, r.sum, open.id);
        sample.run(open.id, now, receivedAt, r.sum, r.yesAsk ?? null, r.noAsk ?? null);
      } else if (open && !below) {
        const ms = Math.max(0, now - Number(open.opened_at));
        close.run(now, receivedAt, ms, Math.floor(ms / 1000), r.sum, open.id);
        sample.run(open.id, now, receivedAt, r.sum, r.yesAsk ?? null, r.noAsk ?? null);
        stats.closed++;
      }
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return stats;
}

// ---------- análisis ----------

export function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
export const bogotaDay = (ms) => dayFmt.format(new Date(ms)); // YYYY-MM-DD

// ISO 8601 con milisegundos y zona -05:00 (Bogotá no tiene horario de verano).
export function bogotaIso(ms) {
  if (ms == null) return null;
  return new Date(ms - 5 * 3600_000).toISOString().replace("Z", "-05:00");
}

// Huecos por día (America/Bogota). Promedio y mediana solo con huecos cerrados.
export function groupByDay(gaps) {
  const days = new Map();
  for (const g of gaps) {
    const d = bogotaDay(g.openedAt);
    if (!days.has(d)) days.set(d, { day: d, count: 0, closedCount: 0, openCount: 0, durs: [] });
    const e = days.get(d);
    e.count++;
    if (g.open) e.openCount++; else { e.closedCount++; e.durs.push(g.durationMs / 1000); }
  }
  return [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1)).map(({ durs, ...e }) => ({
    ...e,
    avgDurationSeconds: durs.length ? durs.reduce((a, b) => a + b, 0) / durs.length : null,
    medianDurationSeconds: median(durs),
  }));
}

const fs1 = (x) => (x < 10 ? x.toFixed(2) : x.toFixed(1));

// Regla de conclusión, calculada solo con huecos cerrados.
export function conclude(closedSeconds, rule = CONCLUSION_RULE) {
  const n = closedSeconds.length;
  const under = closedSeconds.filter((s) => s < rule.limitSeconds).length;
  const med = median(closedSeconds);
  const share = n ? under / n : null;
  const criterion = `consistente = al menos ${rule.minClosed} huecos cerrados, mediana < ${rule.limitSeconds} s y ≥ ${Math.round(rule.minShareUnder * 100)} % de los cerrados < ${rule.limitSeconds} s`;
  const base = { closedCount: n, under30Count: under, under30Share: share, medianSeconds: med, criterion, rule };
  if (n === 0) return { ...base, status: "pending", telegramSufficient: null,
    text: "Pendiente: aún no hay huecos reales cerrados (suma de asks < 1.00 que haya vuelto a ≥ 1.00). No se puede concluir nada sobre su duración." };
  const meets = med < rule.limitSeconds && share >= rule.minShareUnder;
  if (n < rule.minClosed) return { ...base, status: "preliminary", telegramSufficient: null,
    text: `Preliminar: solo ${n} hueco(s) cerrado(s) (se necesitan ${rule.minClosed}). Mediana ${fs1(med)} s; ${under} de ${n} duraron < ${rule.limitSeconds} s.` +
      (meets ? " Por ahora apunta a que el aviso por Telegram no alcanza, pero falta muestra." : " Por ahora no apunta a huecos consistentemente cortos.") };
  if (meets) return { ...base, status: "telegram_insufficient", telegramSufficient: false,
    text: `Los huecos duran menos de ${rule.limitSeconds} s de forma consistente (mediana ${fs1(med)} s; ${under} de ${n} cerrados, ${Math.round(share * 100)} %, < ${rule.limitSeconds} s). El aviso por Telegram no alcanza: se necesita ejecución automática.` };
  return { ...base, status: "not_met", telegramSufficient: null,
    text: `Los datos no cumplen el criterio de huecos consistentemente < ${rule.limitSeconds} s (mediana ${fs1(med)} s; ${under} de ${n} cerrados, ${Math.round(share * 100)} %, < ${rule.limitSeconds} s). No se puede afirmar que el aviso por Telegram no alcance.` };
}

function rowOut(r, now) {
  const open = r.closed_at == null;
  const durationMs = open ? Math.max(0, now - r.opened_at) : (r.duration_ms ?? (r.closed_at - r.opened_at));
  return {
    id: r.id,
    marketId: r.market_id,
    event: r.event,
    market: r.market,
    sum: r.sum,
    margin: r.margin,
    minSum: r.min_sum,
    openedAt: r.opened_at,
    closedAt: r.closed_at,
    open,
    durationSeconds: durationMs / 1000, // con decimales (precisión de ms)
    // campos nuevos
    durationMs,
    openedAtIso: bogotaIso(r.opened_at),
    closedAtIso: bogotaIso(r.closed_at),
    openedReceivedAt: r.opened_received_at ?? null,
    closedReceivedAt: r.closed_received_at ?? null,
    lastSeenAt: r.last_seen_at ?? null,
    prevSampleAt: r.prev_sample_at ?? null,
    sampleIntervalMs: r.sample_interval_ms ?? null,
    samples: r.samples ?? null,
    closeSum: r.close_sum ?? null,
    // tiempo mínimo seguro en que el hueco estuvo abierto: de la primera a la última lectura < 1.00
    seenOpenSeconds: r.last_seen_at != null ? (r.last_seen_at - r.opened_at) / 1000 : null,
  };
}

// Filas + resumen + análisis de latencia.
export function getHistory(db, now = Date.now(), limit = 1000, opts = {}) {
  const intervalMs = opts.intervalMs ?? null;
  const rows = db.prepare("SELECT * FROM gap_history ORDER BY opened_at DESC LIMIT ?").all(limit).map((r) => rowOut(r, now));
  const total = db.prepare("SELECT COUNT(*) AS n FROM gap_history").get().n;
  const top = db.prepare("SELECT market_id, market, event, COUNT(*) AS n FROM gap_history GROUP BY market_id ORDER BY n DESC, MAX(opened_at) DESC LIMIT 1").get();
  const durs = rows.map((r) => r.durationSeconds);
  // Análisis sobre todas las filas (no solo las 1000 mostradas).
  const all = db.prepare("SELECT opened_at, closed_at, duration_ms FROM gap_history").all().map((r) => ({
    openedAt: r.opened_at, open: r.closed_at == null, durationMs: r.duration_ms ?? (r.closed_at != null ? r.closed_at - r.opened_at : null),
  }));
  const closedSeconds = all.filter((g) => !g.open).map((g) => g.durationMs / 1000);
  const firstRaw = db.prepare("SELECT * FROM gap_history ORDER BY opened_at ASC, id ASC LIMIT 1").get();
  const first = firstRaw ? rowOut(firstRaw, now) : null;
  return {
    summary: {
      totalGaps: total,
      openGaps: all.filter((g) => g.open).length,
      avgDurationSeconds: durs.length ? durs.reduce((a, b) => a + b, 0) / durs.length : 0,
      maxDurationSeconds: durs.length ? Math.max(...durs) : 0,
      topMarket: top ? { marketId: top.market_id, market: top.market, event: top.event, count: top.n } : null,
      // nuevos
      closedGaps: closedSeconds.length,
      medianReactionSeconds: median(closedSeconds), // mediana de duraciones de huecos cerrados; los abiertos no entran
      avgClosedDurationSeconds: closedSeconds.length ? closedSeconds.reduce((a, b) => a + b, 0) / closedSeconds.length : null,
    },
    byDay: groupByDay(all),
    firstGap: first, // fila más antigua (primer hueco real registrado)
    conclusion: conclude(closedSeconds),
    sampling: {
      intervalMs,
      uncertaintySeconds: intervalMs != null ? intervalMs / 1000 : null,
      note: "Cada duración tiene una incertidumbre de aproximadamente un intervalo de muestreo (la apertura y el cierre reales ocurren entre dos lecturas). Un hueco que abre y cierra entre dos lecturas no se registra.",
      timezone: TZ,
    },
    rows,
    generatedAt: now,
  };
}

// Rastreador con setTimeout encadenado: nunca hay dos lecturas a la vez. Si una lectura tarda más que el
// intervalo, la siguiente espera al menos minGapMs. Ante errores repetidos aplica backoff hasta maxBackoffMs.
export function startTracker(db, { getMarkets, intervalMs = DEFAULT_TRACK_INTERVAL_MS, minGapMs = 250, maxBackoffMs = 60000, log = console, onTick } = {}) {
  let stopped = false, timer = null, prevAt = null, failures = 0;
  const state = { intervalMs, ticks: 0, lastTickAt: null, lastDurationMs: null, lastError: null, running: false };
  const tick = async () => {
    if (stopped || state.running) return;
    state.running = true;
    const at = Date.now();
    let elapsed = 0;
    try {
      // getMarkets() devuelve mercados con asks reales de la CLOB: {markets: [{id, event, question, sum, ...}], receivedAt?}
      const res = await getMarkets();
      const receivedAt = res.receivedAt ?? Date.now();
      const s = applyReadings(db, res.markets, at, { receivedAt, prevAt, intervalMs });
      prevAt = at;
      failures = 0;
      state.ticks++; state.lastTickAt = at; state.lastError = null;
      onTick?.(res, at, receivedAt);
      if (s.opened || s.closed) log.log(`[historial] ${new Date(at).toISOString()} ${res.markets.length} mercados · abiertos ${s.opened} · cerrados ${s.closed}`);
    } catch (e) {
      failures++;
      state.lastError = String(e.message || e);
      log.error("[historial] escaneo falló:", e.message || e);
    } finally {
      elapsed = Date.now() - at;
      state.lastDurationMs = elapsed;
      state.running = false;
      if (!stopped) {
        const base = failures ? Math.min(maxBackoffMs, intervalMs * 2 ** Math.min(failures, 10)) : intervalMs;
        timer = setTimeout(tick, Math.max(minGapMs, base - elapsed));
      }
    }
  };
  tick();
  const stop = () => { stopped = true; clearTimeout(timer); };
  stop.state = state;
  return stop;
}
