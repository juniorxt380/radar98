// Ruta de la base SQLite compartida por el servidor y los scripts de mantenimiento.
// DATABASE_PATH si está definida; si no, /data/radar98.sqlite cuando /data existe y se puede escribir;
// si no hay volumen, SQLite EN MEMORIA (":memory:"): se pierde al reiniciar o redesplegar.
import fs from "node:fs";

export function resolveDbPath(env = process.env) {
  if (env.DATABASE_PATH) return { path: env.DATABASE_PATH, source: "DATABASE_PATH" };
  try {
    if (fs.statSync("/data").isDirectory()) { fs.accessSync("/data", fs.constants.W_OK); return { path: "/data/radar98.sqlite", source: "volumen /data" }; }
  } catch {}
  return { path: ":memory:", source: "sin volumen (memoria)" };
}
