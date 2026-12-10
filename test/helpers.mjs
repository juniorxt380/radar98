// Motor de base para las pruebas. Las mismas pruebas corren contra los dos motores de db.mjs:
//   RADAR98_TEST_DB=sqlite (por defecto)  → node:sqlite (archivo o ":memory:")
//   RADAR98_TEST_DB=libsql-file           → @libsql/client con URL file: (mismo cliente que Turso, sin red)
//   RADAR98_TEST_DB=libsql-url            → @libsql/client contra RADAR98_TEST_LIBSQL_URL (p. ej. un sqld local),
//                                           con RADAR98_TEST_LIBSQL_TOKEN opcional. Borra las tablas antes de cada base nueva.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, migrate } from "../gaps.mjs";
import { createLibsqlClient, wrapLibsql } from "../db.mjs";

export const BACKEND = process.env.RADAR98_TEST_DB || "sqlite";
const TABLES = ["gap_samples", "gap_history", "execution_simulations", "simulation_settings", "execution_attempts", "executor_state"];
const seen = new Set();
const quiet = { log() {}, warn() {}, error() {} };

export async function openTestDb(file = ":memory:") {
  if (BACKEND === "sqlite") return openDb(file);
  if (BACKEND === "libsql-file") {
    let f = file;
    if (f === ":memory:") f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "radar98-libsql-")), "t.sqlite");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const client = await createLibsqlClient({ url: "file:" + f });
    return migrate(wrapLibsql(client, { log: quiet }));
  }
  if (BACKEND === "libsql-url") {
    const client = await createLibsqlClient({ url: process.env.RADAR98_TEST_LIBSQL_URL, authToken: process.env.RADAR98_TEST_LIBSQL_TOKEN });
    const db = wrapLibsql(client, { log: quiet });
    if (file === ":memory:" || !seen.has(file)) { for (const t of TABLES) await db.exec(`DROP TABLE IF EXISTS ${t}`); seen.add(file); }
    return migrate(db);
  }
  throw new Error("RADAR98_TEST_DB desconocido: " + BACKEND);
}
