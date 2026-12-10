// Capa de acceso a la base: la MISMA interfaz asíncrona para dos motores.
//   - "turso": @libsql/client (Turso en la nube, un sqld propio o un archivo file: con el mismo cliente).
//   - "sqlite": node:sqlite DatabaseSync (archivo local o ":memory:"). Es síncrono por dentro; aquí se envuelve
//     en promesas para que gaps.mjs, simulation.mjs y executor.mjs usen un solo código para los dos motores.
//
// Interfaz (todas devuelven promesas):
//   all(sql, args)  → filas como objetos planos
//   get(sql, args)  → primera fila o null
//   run(sql, args)  → { changes, lastInsertRowid }
//   exec(sql)       → varias sentencias separadas por ";" (migraciones)
//   batch([{sql, args}]) → todas o ninguna (transacción de escritura); devuelve [{ changes, lastInsertRowid }]
//   close()
// Nunca se guarda ni se imprime el token: los mensajes de error pasan por redactSecrets().
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const normArgs = (args) => (args ?? []).map((v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v));

// Quita de un texto el token, parámetros authToken=… de una URL y cualquier cosa con forma de JWT.
export function redactSecrets(text, secrets = []) {
  let s = String(text ?? "");
  for (const v of secrets) if (v && String(v).length >= 6) s = s.split(String(v)).join("[token oculto]");
  return s
    .replace(/(authToken|auth_token|token)=([^&\s"']+)/gi, "$1=[oculto]")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[jwt oculto]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [oculto]")
    .slice(0, 500);
}

// Solo protocolo + host (+ puerto) de una URL de Turso, para logs y para la API. Nunca la query.
export function describeUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "file:") return "file:" + (u.pathname || "");
    return `${u.protocol}//${u.host}`;
  } catch { return "(URL inválida)"; }
}

// ---------- node:sqlite ----------

export function wrapNodeSqlite(raw, info = {}) {
  const cache = new Map();
  const stmt = (sql) => { let s = cache.get(sql); if (!s) { s = raw.prepare(sql); cache.set(sql, s); } return s; };
  const runSync = (sql, args) => { const r = stmt(sql).run(...normArgs(args)); return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }; };
  return {
    kind: "sqlite",
    info,
    async all(sql, args) { return stmt(sql).all(...normArgs(args)); },
    async get(sql, args) { return stmt(sql).get(...normArgs(args)) ?? null; },
    async run(sql, args) { return runSync(sql, args); },
    async exec(sql) { raw.exec(sql); },
    // Síncrono por dentro: ninguna otra operación puede colarse entre BEGIN y COMMIT.
    async batch(stmts) {
      raw.exec("BEGIN");
      try { const out = stmts.map((s) => runSync(s.sql, s.args)); raw.exec("COMMIT"); return out; }
      catch (e) { try { raw.exec("ROLLBACK"); } catch {} throw e; }
    },
    async close() { try { raw.close(); } catch {} },
  };
}

export function openSqlite(file = ":memory:") {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  return wrapNodeSqlite(new DatabaseSync(file), { path: file });
}

// ---------- @libsql/client (Turso) ----------

function rowsOf(rs) {
  const cols = rs.columns;
  return rs.rows.map((r) => { const o = {}; for (let i = 0; i < cols.length; i++) o[cols[i]] = r[i]; return o; });
}
const runOf = (rs) => ({ changes: Number(rs.rowsAffected ?? 0), lastInsertRowid: rs.lastInsertRowid != null ? Number(rs.lastInsertRowid) : null });

// health: objeto compartido con el servidor ({ failures, lastError, lastErrorAt, ... }). Si Turso falla después
// de arrancar, cada operación fallida se cuenta y se registra en el log (como máximo un log cada logEveryMs) y el
// error se propaga: quien llamó decide (el rastreador lo registra y reintenta con backoff; la API responde 500).
export function wrapLibsql(client, { info = {}, secrets = [], health = {}, log = console, logEveryMs = 30000, now = Date.now } = {}) {
  health.failures ??= 0; health.lastError ??= null; health.lastErrorAt ??= null; health.lastOkAt ??= null;
  let lastLogAt = 0, suppressed = 0, failing = false;
  const guard = (op) => async (...a) => {
    try {
      const out = await op(...a);
      health.lastOkAt = now();
      if (failing) { failing = false; log.log(`[almacenamiento] Turso responde otra vez (${health.failures} operación(es) fallida(s) en total).`); }
      return out;
    } catch (e) {
      const msg = redactSecrets(e?.message || e, secrets);
      health.failures++; health.lastError = msg; health.lastErrorAt = now(); failing = true;
      if (now() - lastLogAt >= logEveryMs) {
        log.error(`[almacenamiento] Turso: la operación falló y NO se guardó (${msg})${suppressed ? ` · ${suppressed} fallo(s) más sin mostrar` : ""}`);
        lastLogAt = now(); suppressed = 0;
      } else suppressed++;
      const err = new Error(`Turso: ${msg}`);
      err.code = e?.code;
      throw err;
    }
  };
  return {
    kind: "turso",
    info,
    health,
    all: guard(async (sql, args) => rowsOf(await client.execute({ sql, args: normArgs(args) }))),
    get: guard(async (sql, args) => rowsOf(await client.execute({ sql, args: normArgs(args) }))[0] ?? null),
    run: guard(async (sql, args) => runOf(await client.execute({ sql, args: normArgs(args) }))),
    exec: guard(async (sql) => { await client.executeMultiple(sql); }),
    batch: guard(async (stmts) => (await client.batch(stmts.map((s) => ({ sql: s.sql, args: normArgs(s.args) })), "write")).map(runOf)),
    async close() { try { client.close(); } catch {} },
  };
}

// Crea el cliente de libsql. file: usa el paquete con binario nativo; libsql:/https:/wss: usan el cliente web
// (fetch/WebSocket de Node), que no necesita binario nativo.
export async function createLibsqlClient({ url, authToken }) {
  const isFile = String(url).startsWith("file:");
  const mod = isFile ? await import("@libsql/client") : await import("@libsql/client/web");
  return mod.createClient({ url, authToken: authToken || undefined, intMode: "number" });
}

export function withTimeout(promise, ms, what = "operación") {
  let t;
  return Promise.race([
    promise,
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what}: sin respuesta en ${ms} ms`)), ms); t.unref?.(); }),
  ]).finally(() => clearTimeout(t));
}
