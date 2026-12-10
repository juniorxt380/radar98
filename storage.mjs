// Elige y abre la base de Radar 98, y crea/migra TODO el esquema al arrancar (CREATE TABLE IF NOT EXISTS + ALTER).
//
// Prioridad:
//   1. TURSO_URL definida → Turso (@libsql/client) con TURSO_AUTH_TOKEN.
//   2. Turso no responde al arrancar (red, URL, token inválido, migración fallida) → SQLite EN MEMORIA, con un log
//      claro y el motivo (sin el token). No se cae al archivo local: así el fallback es evidente.
//   3. TURSO_URL no definida → comportamiento anterior (dbpath.mjs): DATABASE_PATH, volumen /data, o memoria.
//
// Si Turso se cae DESPUÉS de arrancar no se cambia de motor en caliente: cada operación fallida se registra en el log
// ("[almacenamiento] Turso: la operación falló y NO se guardó …"), se cuenta en storage.health y el error llega a quien
// llamó (el rastreador lo registra y reintenta con backoff; la API responde 500; el ejecutor no envía nada).
import { openSqlite, createLibsqlClient, wrapLibsql, redactSecrets, describeUrl, withTimeout } from "./db.mjs";
import { resolveDbPath } from "./dbpath.mjs";
import { migrate } from "./gaps.mjs";
import { migrateSimulation } from "./simulation.mjs";
import { migrateExecutor } from "./executor.mjs";

export const DEFAULT_TURSO_TIMEOUT_MS = 8000;

// Todas las tablas: gap_history, gap_samples, simulation_settings, execution_simulations, execution_attempts,
// executor_state (con sus índices y columnas agregadas por migración).
export async function migrateAll(db) {
  await migrate(db);
  await migrateSimulation(db);
  await migrateExecutor(db);
  return db;
}

export async function openStorage({ env = process.env, log = console, timeoutMs } = {}) {
  const tursoKeys = Object.keys(env).filter(k => k.toUpperCase().includes("TURSO"));
  log.log(`Debug entorno: ${env === process.env ? "process.env" : "env inyectado"} · claves con TURSO: ${JSON.stringify(tursoKeys)} · total de claves: ${Object.keys(env).length}`);
  const url = String(env.TURSO_URL ?? "").trim();
  const token = String(env.TURSO_AUTH_TOKEN ?? "").trim();
  const envTimeout = Number(env.TURSO_TIMEOUT_MS);
  const limitMs = timeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_TURSO_TIMEOUT_MS);

  if (url) {
    const where = describeUrl(url);
    const health = { failures: 0, lastError: null, lastErrorAt: null, lastOkAt: null };
    let client = null;
    try {
      if (!token && !url.startsWith("file:")) log.warn("Aviso: TURSO_URL está definida pero TURSO_AUTH_TOKEN no; Turso en la nube lo exige.");
      client = await createLibsqlClient({ url, authToken: token });
      await withTimeout(client.execute("SELECT 1"), limitMs, "Turso");
      const db = wrapLibsql(client, { info: { url: where }, secrets: [token, url], health, log });
      await withTimeout(migrateAll(db), limitMs * 4, "migración del esquema en Turso");
      health.lastOkAt = Date.now();
      log.log(`Almacenamiento: TURSO ${where} (persistente; esquema creado/migrado al arrancar)`);
      return { db, storage: { mode: "turso", persistent: true, source: "TURSO_URL", url: where, path: null, tokenSet: !!token, fallbackReason: null, health } };
    } catch (e) {
      try { client?.close(); } catch {}
      const reason = redactSecrets(e?.message || e, [token, url]);
      log.error(`Turso no responde: usando SQLite EN MEMORIA, los datos se pierden al reiniciar (destino ${where}; motivo: ${reason})`);
      const db = await migrateAll(openSqlite(":memory:"));
      return { db, storage: { mode: "memory", persistent: false, source: "fallback: Turso no responde", url: where, path: ":memory:", tokenSet: !!token, fallbackReason: reason, health: null } };
    }
  }

  const info = resolveDbPath(env);
  const db = await migrateAll(openSqlite(info.path));
  const memory = info.path === ":memory:";
  log.log(`Almacenamiento: TURSO_URL no definida → SQLite ${memory ? "EN MEMORIA (sin volumen: se pierde al reiniciar)" : info.path} [${info.source}]`);
  return { db, storage: { mode: memory ? "memory" : "file", persistent: !memory, source: info.source, url: null, path: info.path, tokenSet: false, fallbackReason: null, health: null } };
}

// Lo que se puede mostrar por la API: nunca el token ni la URL completa (solo protocolo + host).
export function publicStorage(storage) {
  const h = storage.health;
  return {
    mode: storage.mode, persistent: storage.persistent, source: storage.source, path: storage.path, url: storage.url,
    tokenSet: storage.tokenSet, fallbackReason: storage.fallbackReason,
    health: h ? { failures: h.failures, lastError: h.lastError, lastErrorAt: h.lastErrorAt, lastOkAt: h.lastOkAt } : null,
  };
}
