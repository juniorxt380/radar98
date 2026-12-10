// Rearme manual del kill switch del ejecutor, después de revisar la cuenta en Polymarket.
// Uso (en el servicio de Railway, con las mismas variables que el servidor):
//   node scripts/executor-reset.mjs                                  → solo muestra el estado
//   node scripts/executor-reset.mjs --confirm "revisé las posiciones abiertas"
// Usa la misma base que el servidor (storage.mjs): Turso si TURSO_URL está definida (con TURSO_AUTH_TOKEN); si no,
// DATABASE_PATH o el volumen /data. Si la base queda en memoria (sin Turso/volumen, o Turso no responde) no hace nada.
// Marca como revisadas las exposiciones abiertas y apaga el kill switch. NO borra la pérdida acumulada: si ya
// alcanzó EXEC_MAX_LOSS_USD, el siguiente intento lo vuelve a activar. No hay endpoint HTTP para esto a propósito.
import { openStorage } from "../storage.mjs";
import { getKillSwitch, resetKillSwitch, cumulativeLoss } from "../executor.mjs";

const i = process.argv.indexOf("--confirm");
const note = i > 0 ? process.argv[i + 1] : null;
const { db, storage } = await openStorage();
if (!storage.persistent) { console.error("No hay base persistente (TURSO_URL, DATABASE_PATH o /data). Nada que rearmar."); await db.close(); process.exit(1); }
const before = await getKillSwitch(db);
console.log(`Base: ${storage.mode === "turso" ? "Turso " + storage.url : storage.path}`);
console.log(`Kill switch: ${before.active ? "ACTIVO — " + before.reason : "inactivo"}`);
console.log(`Pérdida acumulada (peor caso): ${(await cumulativeLoss(db)).toFixed(2)} USD`);
const open = await db.all("SELECT id, market, status, reason FROM execution_attempts WHERE exposure_open = 1 OR in_flight = 1");
for (const r of open) console.log(`  exposición #${r.id} [${r.status}] ${r.market} — ${r.reason}`);
if (!note) { console.log('\nPara rearmar: node scripts/executor-reset.mjs --confirm "nota de revisión"'); await db.close(); process.exit(0); }
const after = await resetKillSwitch(db, note);
console.log(`Rearmado. Kill switch: ${after.active ? "activo" : "inactivo"}; ${open.length} exposición(es) marcadas como revisadas.`);
await db.close();
