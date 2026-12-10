// Prioridad de almacenamiento, fallback a memoria y que el token nunca salga en logs ni en la API.
// Sin red externa: Turso se prueba con el modo file: de @libsql/client (mismo cliente, sin la nube), con un puerto
// local cerrado y con un servidor local que nunca responde. Si RADAR98_TEST_LIBSQL_URL apunta a un sqld local, también
// se prueba contra él (token correcto e incorrecto).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { openStorage, publicStorage } from "../storage.mjs";
import { wrapLibsql, redactSecrets, describeUrl } from "../db.mjs";
import { applyReadings, getHistory } from "../gaps.mjs";
import { setSimulationSettings, processReadings, getSimulations } from "../simulation.mjs";
import { createExecutor } from "../executor.mjs";

const TOKEN = "tok-de-prueba-NO-REAL-abc123xyz789";
const ALL_TABLES = ["execution_attempts", "execution_simulations", "executor_state", "gap_history", "gap_samples", "simulation_settings"];
const capture = () => { const lines = []; const f = (...a) => lines.push(a.join(" ")); return { log: f, warn: f, error: f, lines, text: () => lines.join("\n") }; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "radar98-st-"));
const tables = async (db) => (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).map((r) => r.name);

test("sin TURSO_URL: conserva dbpath.mjs (DATABASE_PATH) y lo dice en el log", async () => {
  const dir = tmp();
  const log = capture();
  const { db, storage } = await openStorage({ env: { DATABASE_PATH: path.join(dir, "r.sqlite") }, log });
  assert.equal(storage.mode, "file");
  assert.equal(storage.persistent, true);
  assert.equal(db.kind, "sqlite");
  assert.match(log.text(), /TURSO_URL no definida/);
  assert.deepEqual((await tables(db)).filter((t) => ALL_TABLES.includes(t)), ALL_TABLES);
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("TURSO_URL (modo file: del mismo cliente): esquema completo creado al arrancar y datos persistentes", async () => {
  const dir = tmp();
  const url = "file:" + path.join(dir, "turso-local.db");
  const log = capture();
  let { db, storage } = await openStorage({ env: { TURSO_URL: url, TURSO_AUTH_TOKEN: TOKEN }, log });
  assert.equal(storage.mode, "turso");
  assert.equal(storage.persistent, true);
  assert.equal(db.kind, "turso");
  assert.deepEqual((await tables(db)).filter((t) => ALL_TABLES.includes(t)), ALL_TABLES);
  const cols = (await db.all("PRAGMA table_info(gap_history)")).map((c) => c.name);
  for (const c of ["duration_ms", "opened_received_at", "closed_received_at", "samples", "close_sum"]) assert.ok(cols.includes(c), c);
  // escribir: un hueco que abre y cierra, una simulación y un intento dry-run del ejecutor
  const t0 = 1_700_000_000_000;
  await applyReadings(db, [{ id: "m1", event: "E", question: "Q", sum: 0.95, yesAsk: 0.45, noAsk: 0.5 }], t0);
  await applyReadings(db, [{ id: "m1", event: "E", question: "Q", sum: 1.01, yesAsk: 0.51, noAsk: 0.5 }], t0 + 3500);
  await setSimulationSettings(db, { enabled: true });
  await processReadings(db, [{ id: "m1", event: "E", question: "Q", sum: 0.95, yesAsk: 0.45, noAsk: 0.5 }]);
  const ex = await createExecutor({ db, env: {}, transport: async () => { throw new Error("no debe haber red"); }, signer: async () => { throw new Error("no firma"); } });
  assert.equal(ex.publicConfig().mode, "dry-run");
  await db.close();
  // reabrir (reinicio): todo sigue ahí
  ({ db, storage } = await openStorage({ env: { TURSO_URL: url, TURSO_AUTH_TOKEN: TOKEN }, log }));
  const h = await getHistory(db, t0 + 10000);
  assert.equal(h.summary.closedGaps, 1);
  assert.equal(h.rows[0].durationMs, 3500);
  assert.equal(h.rows[0].durationSeconds, 3.5);
  assert.equal((await getSimulations(db)).summary.total, 1);
  assert.equal((await getSimulations(db)).settings.enabled, true);
  assert.ok(!log.text().includes(TOKEN), "el token no sale en el log");
  assert.ok(!JSON.stringify(publicStorage(storage)).includes(TOKEN));
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Turso no responde (puerto cerrado): SQLite EN MEMORIA, log claro con motivo y sin token", async () => {
  const log = capture();
  const { db, storage } = await openStorage({ env: { TURSO_URL: `http://127.0.0.1:9/?authToken=${TOKEN}`, TURSO_AUTH_TOKEN: TOKEN, DATABASE_PATH: "/tmp/no-se-usa.sqlite" }, log, timeoutMs: 3000 });
  assert.equal(storage.mode, "memory");
  assert.equal(storage.persistent, false);
  assert.equal(storage.path, ":memory:");
  assert.equal(db.kind, "sqlite");
  assert.match(log.text(), /Turso no responde: usando SQLite EN MEMORIA, los datos se pierden al reiniciar/);
  assert.match(log.text(), /motivo: .+/);
  assert.ok(!log.text().includes(TOKEN), "el token no sale en el log");
  assert.ok(!JSON.stringify(publicStorage(storage)).includes(TOKEN));
  assert.equal(storage.url, "http://127.0.0.1:9");
  assert.deepEqual((await tables(db)).filter((t) => ALL_TABLES.includes(t)), ALL_TABLES); // la app sigue funcionando
  await db.close();
});

test("Turso no responde (servidor que cuelga): cae a memoria por tiempo de espera", async () => {
  const sockets = new Set();
  const srv = http.createServer(() => {}); // nunca responde
  srv.on("connection", (s) => sockets.add(s));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const log = capture();
  const t = Date.now();
  const { db, storage } = await openStorage({ env: { TURSO_URL: `http://127.0.0.1:${srv.address().port}`, TURSO_AUTH_TOKEN: TOKEN }, log, timeoutMs: 400 });
  assert.equal(storage.mode, "memory");
  assert.ok(Date.now() - t < 5000);
  assert.match(log.text(), /Turso no responde: .*sin respuesta en 400 ms/);
  assert.ok(!log.text().includes(TOKEN));
  await db.close();
  for (const s of sockets) s.destroy();
  await new Promise((r) => srv.close(r));
});

test("Turso se cae después de arrancar: el error se registra, se cuenta y se propaga (nada en silencio)", async () => {
  let fail = false;
  const fake = {
    execute: async () => { if (fail) throw new Error(`fetch failed: Authorization: Bearer ${TOKEN}`); return { columns: ["n"], rows: [[1]], rowsAffected: 0, lastInsertRowid: undefined }; },
    executeMultiple: async () => {}, batch: async () => { if (fail) throw new Error("conexión cerrada"); return []; }, close() {},
  };
  const log = capture();
  const health = {};
  const db = wrapLibsql(fake, { secrets: [TOKEN], health, log, logEveryMs: 0 });
  assert.deepEqual(await db.get("SELECT 1 AS n"), { n: 1 });
  fail = true;
  await assert.rejects(db.run("INSERT INTO x VALUES (1)"), /Turso:/);
  await assert.rejects(db.batch([{ sql: "INSERT INTO x VALUES (1)" }]), /conexión cerrada/);
  assert.equal(health.failures, 2);
  assert.match(log.text(), /\[almacenamiento\] Turso: la operación falló y NO se guardó/);
  assert.ok(!log.text().includes(TOKEN) && !String(health.lastError).includes(TOKEN));
  fail = false;
  await db.get("SELECT 1 AS n");
  assert.match(log.text(), /Turso responde otra vez/);
});

test("redacción: token, authToken en URL y JWT", () => {
  const jwt = "eyJhbGciOiJFZERTQSJ9.eyJhIjoicncifQ.c2lnbmF0dXJhX2RlX3BydWViYQ";
  const s = redactSecrets(`x ${TOKEN} libsql://db.turso.io?authToken=abc ${jwt}`, [TOKEN]);
  assert.ok(!s.includes(TOKEN) && !s.includes("authToken=abc") && !s.includes(jwt));
  assert.equal(describeUrl("libsql://radar98-org.turso.io?authToken=zzz"), "libsql://radar98-org.turso.io");
});

const LOCAL = process.env.RADAR98_TEST_LIBSQL_URL;
test("sqld local (opcional): token correcto conecta; token incorrecto cae a memoria sin filtrar el token", { skip: !LOCAL && "RADAR98_TEST_LIBSQL_URL no definida" }, async () => {
  const good = process.env.RADAR98_TEST_LIBSQL_TOKEN || "";
  let log = capture();
  let o = await openStorage({ env: { TURSO_URL: LOCAL, TURSO_AUTH_TOKEN: good }, log, timeoutMs: 5000 });
  assert.equal(o.storage.mode, "turso");
  assert.deepEqual((await tables(o.db)).filter((t) => ALL_TABLES.includes(t)), ALL_TABLES);
  await o.db.close();
  if (good) {
    log = capture();
    const bad = good.slice(0, -6) + "AAAAAA";
    o = await openStorage({ env: { TURSO_URL: LOCAL, TURSO_AUTH_TOKEN: bad }, log, timeoutMs: 5000 });
    assert.equal(o.storage.mode, "memory");
    assert.match(log.text(), /Turso no responde: usando SQLite EN MEMORIA/);
    assert.ok(!log.text().includes(bad) && !log.text().includes(good));
    await o.db.close();
  }
});
