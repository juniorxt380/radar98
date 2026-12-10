// Rearme manual del kill switch del ejecutor, después de revisar la cuenta en Polymarket.
// Uso (en el servicio de Railway, con el volumen montado):
//   node scripts/executor-reset.mjs --confirm "revisé las posiciones abiertas"
// Marca como revisadas las exposiciones abiertas y apaga el kill switch. NO borra la pérdida acumulada: si ya
// alcanzó EXEC_MAX_LOSS_USD, el siguiente intento lo vuelve a activar. No hay endpoint HTTP para esto a propósito.
import { openDb } from "../gaps.mjs";
import { resolveDbPath } from "../dbpath.mjs";
import { migrateExecutor, getKillSwitch, resetKillSwitch, cumulativeLoss } from "../executor.mjs";

const i = process.argv.indexOf("--confirm");
const note = i > 0 ? process.argv[i + 1] : null;
const info = resolveDbPath();
if (info.path === ":memory:") { console.error("No hay base persistente (DATABASE_PATH o /data). Nada que rearmar."); process.exit(1); }
const db = migrateExecutor(openDb(info.path));
const before = getKillSwitch(db);
console.log(`Base: ${info.path}`);
console.log(`Kill switch: ${before.active ? "ACTIVO — " + before.reason : "inactivo"}`);
console.log(`Pérdida acumulada (peor caso): ${cumulativeLoss(db).toFixed(2)} USD`);
const open = db.prepare("SELECT id, market, status, reason FROM execution_attempts WHERE exposure_open = 1 OR in_flight = 1").all();
for (const r of open) console.log(`  exposición #${r.id} [${r.status}] ${r.market} — ${r.reason}`);
if (!note) { console.log('\nPara rearmar: node scripts/executor-reset.mjs --confirm "nota de revisión"'); db.close(); process.exit(0); }
const after = resetKillSwitch(db, note);
console.log(`Rearmado. Kill switch: ${after.active ? "activo" : "inactivo"}; ${open.length} exposición(es) marcadas como revisadas.`);
db.close();
