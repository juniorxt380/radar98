import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTestDb } from "./helpers.mjs";
import {
  computeTwoSidedStake, migrateSimulation, processReadings, getSimulations, getSimulationSettings, setSimulationSettings,
  normalizeSettings, FEE_RATE, DEFAULT_SIM_THRESHOLD, SIMULATED_DELAY_MS,
} from "../simulation.mjs";

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const newDb = async (file = ":memory:") => (await migrateSimulation(await openTestDb(file)));
const reading = (id, yesAsk, noAsk) => ({ id, event: "Ev " + id, question: "¿Q " + id + "?", yesAsk, noAsk, sum: yesAsk + noAsk });
// Reloj falso: cada llamada avanza 1 ms desde t0.
const clock = (t0 = 1_700_000_000_000) => { let t = t0; return () => t++; };

test("stake: igual cantidad de tokens en ambas patas y el stake total es el presupuesto", async () => {
  const c = computeTwoSidedStake({ yesAsk: 0.45, noAsk: 0.5, budget: 100 });
  near(c.sum, 0.95);
  near(c.tokens, 100 / 0.95);
  near(c.stakeYes / 0.45, c.stakeNo / 0.5);   // mismos tokens en SÍ y NO
  near(c.stakeYes / 0.45, c.tokens);
  near(c.stakeYes + c.stakeNo, 100);          // gasta exactamente B
  near(c.stakeYes, 100 * 0.45 / 0.95);
  assert.ok(Math.abs(c.stakeYes - c.stakeNo) > 1, "no es el reparto 50/50 del simulador viejo");
});

test("ganancia neta = q - costo - comisión (tasa 0.02 · p · (1-p) · tokens por pata)", async () => {
  assert.equal(FEE_RATE, 0.02);
  const yes = 0.45, no = 0.5, B = 100;
  const q = B / (yes + no);
  const fee = 0.02 * yes * (1 - yes) * q + 0.02 * no * (1 - no) * q;
  const c = computeTwoSidedStake({ yesAsk: yes, noAsk: no, budget: B });
  near(c.fee, fee);
  near(c.grossProfit, q - B);
  near(c.netProfit, q * 1 - (c.stakeYes + c.stakeNo) - fee);
  assert.equal(c.profitable, true);
  // valores numéricos conocidos
  near(c.tokens, 105.26315789473684, 1e-9);
  near(c.netProfit, 5.263157894736842 - fee, 1e-9);
});

test("ganancia neta no positiva se marca y se registra igual", async () => {
  // suma 0.995: ganancia bruta 0.5 sobre 100, la comisión (~1) la deja negativa
  const c = computeTwoSidedStake({ yesAsk: 0.5, noAsk: 0.495, budget: 100 });
  assert.ok(c.grossProfit > 0);
  assert.ok(c.netProfit < 0);
  assert.equal(c.profitable, false);
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true, threshold: 1 }));
  const r = (await processReadings(db, [reading("neg", 0.5, 0.495)], { now: clock() }));
  assert.equal(r.simulated.length, 1);
  assert.equal(r.simulated[0].profitable, false);
  const s = (await getSimulations(db));
  assert.equal(s.rows[0].profitable, false);
  assert.equal(s.summary.notProfitable, 1);
});

test("entradas inválidas lanzan error", async () => {
  assert.throws(() => computeTwoSidedStake({ yesAsk: 0, noAsk: 0.5 }));
  assert.throws(() => computeTwoSidedStake({ yesAsk: 0.5, noAsk: 1 }));
  assert.throws(() => computeTwoSidedStake({ yesAsk: 0.5, noAsk: 0.4, budget: -1 }));
  assert.throws(() => computeTwoSidedStake({ yesAsk: NaN, noAsk: 0.4 }));
});

test("por defecto la simulación está desactivada, umbral 0.96 y presupuesto 100", async () => {
  const db = (await newDb());
  assert.deepEqual((await getSimulationSettings(db)), { enabled: false, threshold: 0.96, maxStake: 100 });
  assert.equal(DEFAULT_SIM_THRESHOLD, 0.96);
  assert.equal(SIMULATED_DELAY_MS, 0);
  const r = (await processReadings(db, [reading("a", 0.4, 0.5)], { now: clock() }));
  assert.equal(r.simulated.length, 0);
  assert.equal((await getSimulations(db)).summary.total, 0);
});

test("detecta solo suma < umbral de simulación (no <= ni la de visualización 1.00)", async () => {
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true }));
  const r = (await processReadings(db, [reading("a", 0.5, 0.46), reading("b", 0.48, 0.48), reading("c", 0.5, 0.49)], { now: clock() }));
  // a: 0.96 -> no (no es < 0.96, con float 0.5+0.46 = 0.96); b: 0.96 -> idem; c: 0.99 -> no
  assert.equal(r.simulated.length, 0);
  const r2 = (await processReadings(db, [reading("d", 0.47, 0.48)], { now: clock() }));
  assert.equal(r2.simulated.length, 1);
});

test("timestamps: detección <= cálculo <= envío simulado y latencia = envío - detección", async () => {
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true }));
  const now = clock(1_700_000_000_000);
  const detectedAt = 1_699_999_999_990; // llegada de la lectura, antes del reloj del módulo
  const r = (await processReadings(db, [reading("m1", 0.45, 0.5)], { now, readingAt: detectedAt - 250, detectedAt }));
  const row = (await getSimulations(db)).rows[0];
  assert.equal(row.detectedAt, detectedAt);
  assert.equal(row.readingAt, detectedAt - 250);
  assert.ok(row.calculatedAt >= row.detectedAt);
  assert.ok(row.sentAt >= row.calculatedAt);
  assert.equal(row.calculatedAt, 1_700_000_000_000);  // primera llamada al reloj tras calcular
  assert.equal(row.sentAt, 1_700_000_000_001);        // segunda, tras registrar el intento
  assert.equal(row.latencyMs, row.sentAt - row.detectedAt);
  assert.equal(row.latencyMs, 11);
  assert.equal(row.calcMs, 10);
  assert.equal(row.simulatedDelayMs, 0);
  assert.equal(r.simulated[0].latencyMs, 11);
});

test("con el reloj real los timestamps son enteros en ms y consistentes", async () => {
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true }));
  const t0 = Date.now();
  (await processReadings(db, [reading("real", 0.4, 0.5)], { detectedAt: t0 }));
  const row = (await getSimulations(db)).rows[0];
  assert.ok(Number.isInteger(row.latencyMs) && row.latencyMs >= 0 && row.latencyMs < 1000);
  assert.ok(row.detectedAt <= row.calculatedAt && row.calculatedAt <= row.sentAt);
});

test("una simulación por apertura de hueco bajo el umbral; se rearma al volver a >= umbral", async () => {
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true }));
  const now = clock();
  const below = [reading("m", 0.4, 0.5)];
  assert.equal((await processReadings(db, below, { now })).simulated.length, 1);
  const again = (await processReadings(db, [reading("m", 0.39, 0.5)], { now }));
  assert.equal(again.simulated.length, 0);
  assert.equal(again.skippedOpen, 1);
  assert.equal((await processReadings(db, [reading("m", 0.5, 0.5)], { now })).rearmed, 1); // vuelve a >= 0.96
  assert.equal((await processReadings(db, below, { now })).simulated.length, 1);
  assert.equal((await getSimulations(db)).summary.total, 2);
  // otro mercado es independiente
  assert.equal((await processReadings(db, [reading("n", 0.4, 0.5)], { now })).simulated.length, 1);
});

test("rearme también ocurre con la simulación desactivada (sin simulaciones fantasma al reactivar)", async () => {
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true }));
  (await processReadings(db, [reading("m", 0.4, 0.5)], { now: clock() }));
  (await setSimulationSettings(db, { enabled: false }));
  (await processReadings(db, [reading("m", 0.6, 0.5)], { now: clock() })); // sube mientras está desactivada
  (await setSimulationSettings(db, { enabled: true }));
  assert.equal((await processReadings(db, [reading("m", 0.4, 0.5)], { now: clock() })).simulated.length, 1);
});

test("el presupuesto y el umbral de ajustes se usan en el cálculo", async () => {
  const db = (await newDb());
  (await setSimulationSettings(db, { enabled: true, threshold: 0.9, maxStake: 250 }));
  assert.equal((await processReadings(db, [reading("a", 0.46, 0.46)], { now: clock() })).simulated.length, 0); // 0.92 no < 0.90
  assert.equal((await processReadings(db, [reading("b", 0.4, 0.45)], { now: clock() })).simulated.length, 1);
  const row = (await getSimulations(db)).rows[0];
  near(row.budget, 250);
  near(row.stakeYes + row.stakeNo, 250);
  assert.equal(row.threshold, 0.9);
  near(row.tokens, 250 / 0.85);
});

test("validación de ajustes", async () => {
  assert.ok(normalizeSettings({ enabled: "yes" }).errors.length);
  assert.ok(normalizeSettings({ threshold: 0 }).errors.length);
  assert.ok(normalizeSettings({ threshold: 1.5 }).errors.length);
  assert.ok(normalizeSettings({ threshold: "abc" }).errors.length);
  assert.ok(normalizeSettings({ maxStake: -5 }).errors.length);
  assert.ok(normalizeSettings({ maxStake: null }).errors.length);
  assert.equal(normalizeSettings({ threshold: "0.9" }).settings.threshold, 0.9);
  const db = (await newDb());
  const bad = (await setSimulationSettings(db, { threshold: 2 }));
  assert.equal(bad.ok, false);
  assert.equal((await getSimulationSettings(db)).threshold, 0.96); // no cambió
});

test("persistencia en archivo: simulaciones y ajustes sobreviven a cerrar y reabrir la base", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "radar98-sim-"));
  const file = path.join(dir, "sub", "radar98.sqlite");
  try {
    let db = (await newDb(file));
    (await setSimulationSettings(db, { enabled: true, threshold: 0.9, maxStake: 50 }));
    (await processReadings(db, [reading("p1", 0.4, 0.45)], { now: clock(), isTest: true }));
    await db.close();
    db = (await newDb(file));
    assert.deepEqual((await getSimulationSettings(db)), { enabled: true, threshold: 0.9, maxStake: 50 });
    const s = (await getSimulations(db));
    assert.equal(s.summary.total, 1);
    assert.equal(s.summary.testRows, 1);
    assert.equal(s.rows[0].isTest, true);
    near(s.rows[0].stakeYes + s.rows[0].stakeNo, 50);
    // el episodio abierto también persiste: no se duplica tras reiniciar
    assert.equal((await processReadings(db, [reading("p1", 0.4, 0.45)], { now: clock() })).simulated.length, 0);
    // y gap_history convive en la misma base
    assert.ok((await db.all("SELECT name FROM sqlite_master WHERE name IN ('gap_history','execution_simulations')")).length === 2);
    await db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("en memoria: funciona dentro del proceso y no deja archivo", async () => {
  const db = (await newDb(":memory:"));
  (await setSimulationSettings(db, { enabled: true }));
  (await processReadings(db, [reading("x", 0.4, 0.5)], { now: clock() }));
  assert.equal((await getSimulations(db)).summary.total, 1);
});

test("migración: una base con gap_history previa conserva sus filas", async () => {
  const db = (await openTestDb(":memory:"));
  (await db.run("INSERT INTO gap_history (market_id, event, market, sum, margin, min_sum, opened_at) VALUES ('1','E','M',0.99,1,0.99,1)"));
  (await migrateSimulation(db));
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM gap_history")).n, 1);
});

test("el módulo no importa red ni firma (solo cálculo y registro)", async () => {
  const src = fs.readFileSync(new URL("../simulation.mjs", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ["./gaps.mjs"]);
  assert.ok(!/fetch\(|https?\.request|net\.|crypto|ethers|wallet/i.test(src.replace(/\/\/.*$/gm, "")));
});
