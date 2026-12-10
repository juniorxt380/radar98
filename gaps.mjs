// Historial de huecos de arbitraje: detección en servidor + SQLite (node:sqlite).
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const GAP_THRESHOLD = 1.0;

export function openDb(file) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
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
  return db;
}

// Aplica la máquina de estados a una lista de lecturas {id, event, question, sum}.
// Los mercados que no aparecen en la lista conservan su hueco abierto.
export function applyReadings(db, readings, now = Date.now()) {
  const findOpen = db.prepare("SELECT id, min_sum, opened_at FROM gap_history WHERE market_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1");
  const insert = db.prepare("INSERT INTO gap_history (market_id, event, market, sum, margin, min_sum, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const lower = db.prepare("UPDATE gap_history SET min_sum = ? WHERE id = ?");
  const close = db.prepare("UPDATE gap_history SET closed_at = ?, duration_seconds = ? WHERE id = ?");
  const stats = { opened: 0, updated: 0, closed: 0 };
  db.exec("BEGIN");
  try {
    for (const r of readings) {
      const open = findOpen.get(String(r.id));
      if (!open && r.sum < GAP_THRESHOLD) {
        insert.run(String(r.id), r.event, r.question, r.sum, (1 - r.sum) * 100, r.sum, now);
        stats.opened++;
      } else if (open && r.sum < GAP_THRESHOLD) {
        if (r.sum < open.min_sum) { lower.run(r.sum, open.id); stats.updated++; }
      } else if (open && r.sum >= GAP_THRESHOLD) {
        close.run(now, Math.max(0, Math.floor((now - Number(open.opened_at)) / 1000)), open.id);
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

// Filas + resumen. Para huecos abiertos la duración es el tiempo transcurrido hasta ahora,
// y el promedio / máximo se calculan sobre las duraciones mostradas (incluye abiertos).
export function getHistory(db, now = Date.now(), limit = 1000) {
  const rows = db.prepare("SELECT * FROM gap_history ORDER BY opened_at DESC LIMIT ?").all(limit).map((r) => {
    const open = r.closed_at == null;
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
      durationSeconds: open ? Math.max(0, Math.floor((now - r.opened_at) / 1000)) : r.duration_seconds,
    };
  });
  const total = db.prepare("SELECT COUNT(*) AS n FROM gap_history").get().n;
  const top = db.prepare("SELECT market_id, market, event, COUNT(*) AS n FROM gap_history GROUP BY market_id ORDER BY n DESC, MAX(opened_at) DESC LIMIT 1").get();
  const durs = rows.map((r) => r.durationSeconds);
  return {
    summary: {
      totalGaps: total,
      openGaps: rows.filter((r) => r.open).length,
      avgDurationSeconds: durs.length ? durs.reduce((a, b) => a + b, 0) / durs.length : 0,
      maxDurationSeconds: durs.length ? Math.max(...durs) : 0,
      topMarket: top ? { marketId: top.market_id, market: top.market, event: top.event, count: top.n } : null,
    },
    rows,
    generatedAt: now,
  };
}

export function startTracker(db, { getMarkets, intervalMs = 30000, log = console } = {}) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      // getMarkets() devuelve mercados con asks reales de la CLOB: {id, event, question, sum, ...}
      const { markets: readings } = await getMarkets();
      const s = applyReadings(db, readings);
      if (s.opened || s.closed) log.log(`[historial] ${readings.length} mercados · abiertos ${s.opened} · cerrados ${s.closed}`);
    } catch (e) {
      log.error("[historial] escaneo falló:", e.message || e);
    } finally {
      running = false;
    }
  };
  tick();
  const id = setInterval(tick, intervalMs);
  return () => clearInterval(id);
}
