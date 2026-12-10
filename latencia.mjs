// Genera LATENCIA.md con el análisis de latencia calculado a partir de la base real.
// Uso: node latencia.mjs [ruta.sqlite] [salida.md]
//   - con ruta.sqlite: lee ese archivo SQLite local.
//   - sin ruta: usa la misma base que el servidor (storage.mjs): Turso si TURSO_URL está definida
//     (con TURSO_AUTH_TOKEN), si no DATABASE_PATH o /data/radar98.sqlite. Si queda en memoria, avisa y sale.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { openDb, getHistory, bogotaIso, CONCLUSION_RULE, DEFAULT_TRACK_INTERVAL_MS } from "./gaps.mjs";
import { openStorage } from "./storage.mjs";

const f1 = (x) => (x == null ? "—" : x.toFixed(1));

export function renderLatencia(h, { source = "", intervalMs = DEFAULT_TRACK_INTERVAL_MS, observation = null } = {}) {
  const s = h.summary, c = h.conclusion, g = h.firstGap;
  const L = [];
  L.push("# Latencia de los huecos de Radar 98", "");
  L.push(`Generado: ${bogotaIso(h.generatedAt)} (hora de Bogotá, UTC-5)${source ? ` · fuente: \`${source}\`` : ""}`, "");
  L.push("Un hueco es una lectura con suma de mejores asks de la CLOB (SÍ + NO) **menor que 1.00**. Se cierra con la primera lectura con suma **≥ 1.00**.", "");
  L.push("## Conclusión", "", `**Estado: \`${c.status}\`.** ${c.text}`, "", `Criterio: ${c.criterion}.`, "");
  L.push("## Resumen", "");
  L.push(`- Huecos registrados: ${s.totalGaps} (cerrados ${s.closedGaps}, abiertos ${s.openGaps})`);
  L.push(`- Tiempo mediano de reacción disponible (mediana de duraciones de huecos cerrados; los abiertos no entran): ${s.medianReactionSeconds == null ? "sin datos" : f1(s.medianReactionSeconds) + " s"}`);
  L.push(`- Duración promedio de huecos cerrados: ${s.avgClosedDurationSeconds == null ? "sin datos" : f1(s.avgClosedDurationSeconds) + " s"}`);
  if (c.closedCount) L.push(`- Cerrados con duración < ${CONCLUSION_RULE.limitSeconds} s: ${c.under30Count} de ${c.closedCount} (${Math.round(c.under30Share * 100)} %)`);
  L.push("");
  L.push("## Primer hueco real", "");
  if (!g) L.push("Aún no se capturó un hueco real.");
  else {
    L.push(`- Mercado: ${g.market} (${g.event}, id ${g.marketId})`);
    L.push(`- Apertura (lectura): ${g.openedAtIso}${g.openedReceivedAt ? ` · respuesta CLOB recibida: ${bogotaIso(g.openedReceivedAt)}` : ""}`);
    L.push(`- Cierre: ${g.open ? "sigue abierto" : g.closedAtIso}`);
    L.push(`- Duración: ${g.open ? `${f1(g.durationSeconds)} s hasta ahora` : `${g.durationSeconds.toFixed(3)} s`}`);
    L.push(`- Suma mínima: ${g.minSum.toFixed(4)} (margen ${((1 - g.minSum) * 100).toFixed(2)} %)`);
  }
  L.push("");
  L.push("## Huecos por día (America/Bogota)", "");
  if (!h.byDay.length) L.push("Sin huecos todavía.");
  else {
    L.push("| Día | Huecos | Cerrados | Duración promedio (s) | Mediana (s) |", "|---|---|---|---|---|");
    for (const d of h.byDay) L.push(`| ${d.day} | ${d.count} | ${d.closedCount} | ${f1(d.avgDurationSeconds)} | ${f1(d.medianDurationSeconds)} |`);
  }
  L.push("");
  if (observation) L.push("## Observación en vivo", "", observation, "");
  L.push("## Resolución y limitaciones", "");
  L.push(`- El servidor lee los libros de la CLOB cada \`TRACK_INTERVAL_MS\` = ${intervalMs} ms (sin la caché de 10 s; la lista de mercados de Gamma se renueva cada 60 s). Nunca hay dos lecturas a la vez: si una tarda más que el intervalo, la siguiente espera.`);
  L.push(`- La duración medida tiene una incertidumbre de aproximadamente un intervalo de muestreo (~${(intervalMs / 1000).toFixed(1)} s): la apertura real ocurrió entre la lectura anterior y la de apertura, y el cierre real entre la última lectura < 1.00 y la de cierre.`);
  L.push("- Un hueco que abre y cierra entre dos lecturas no se ve. Si los huecos reales duran menos que el intervalo, el historial los subestima o no los registra.");
  L.push("- Filas registradas con la versión anterior (muestreo de 30 s, caché de 10 s) tienen una incertidumbre de hasta ~40 s; no sirven para medir huecos de menos de 30 s.");
  L.push("- `opened_at` / `closed_at` son el instante de inicio de la lectura; `opened_received_at` / `closed_received_at`, el instante en que llegó la respuesta de la CLOB. Cada lectura dentro de un hueco queda en `gap_samples`.");
  L.push("");
  return L.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const out = process.argv[3] || "LATENCIA.md";
  const intervalMs = Number(process.env.TRACK_INTERVAL_MS) || DEFAULT_TRACK_INTERVAL_MS;
  let db, source;
  if (process.argv[2]) { db = await openDb(process.argv[2]); source = process.argv[2]; }
  else {
    const o = await openStorage();
    if (!o.storage.persistent) { console.error("No hay base persistente (TURSO_URL, DATABASE_PATH o /data): nada que analizar."); await o.db.close(); process.exit(1); }
    db = o.db; source = o.storage.mode === "turso" ? `Turso ${o.storage.url}` : o.storage.path;
  }
  const md = renderLatencia(await getHistory(db, Date.now(), 1000, { intervalMs }), { source: process.env.LATENCIA_SOURCE || source, intervalMs, observation: process.env.LATENCIA_OBS || null });
  fs.writeFileSync(out, md);
  await db.close();
  console.log(`Escrito ${out}`);
}
