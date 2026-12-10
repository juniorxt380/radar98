import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openTestDb } from "./helpers.mjs";
import { openDb, applyReadings, getHistory, median, groupByDay, conclude, bogotaDay, bogotaIso, startTracker } from "../gaps.mjs";
import { candidatesFromGamma, bestAsks, priceCandidates, fetchPricedMarkets, createFreshReader } from "../clob.mjs";
import { renderLatencia } from "../latencia.mjs";

test("máquina de estados: abre, baja mínimo, cierra con duración", async () => {
  const db = (await openTestDb(":memory:"));
  const t0 = 1_700_000_000_000;
  const r = (sum) => [{ id: "m1", event: "Ev", question: "¿Q?", sum }];
  assert.equal((await applyReadings(db, r(1.01), t0)).opened, 0);
  assert.equal((await applyReadings(db, r(0.99), t0 + 1000)).opened, 1);
  assert.equal((await applyReadings(db, r(0.97), t0 + 31000)).updated, 1);
  assert.equal((await applyReadings(db, r(0.98), t0 + 61000)).updated, 0);
  (await applyReadings(db, [], t0 + 91000)); // desaparece: sigue abierto
  let h = (await getHistory(db, t0 + 101000));
  assert.equal(h.rows[0].open, true);
  assert.equal(h.rows[0].durationSeconds, 100);
  assert.equal(h.rows[0].minSum, 0.97);
  assert.equal((await applyReadings(db, r(1.0), t0 + 121000)).closed, 1);
  h = (await getHistory(db, t0 + 999999));
  const row = h.rows[0];
  assert.equal(row.open, false);
  assert.equal(row.durationSeconds, 120);
  assert.equal(row.closedAt, t0 + 121000);
  assert.ok(Math.abs(row.margin - 1) < 1e-9);
  assert.equal(row.sum, 0.99);
  // segundo hueco del mismo mercado + otro mercado
  (await applyReadings(db, r(0.95), t0 + 200000));
  (await applyReadings(db, [{ id: "m2", event: "E2", question: "Q2", sum: 0.9 }], t0 + 200000));
  (await applyReadings(db, [...r(1.02), { id: "m2", event: "E2", question: "Q2", sum: 1.1 }], t0 + 210000));
  h = (await getHistory(db, t0 + 300000));
  assert.equal(h.summary.totalGaps, 3);
  assert.equal(h.summary.topMarket.marketId, "m1");
  assert.equal(h.summary.topMarket.count, 2);
  assert.equal(h.summary.maxDurationSeconds, 120);
  assert.ok(Math.abs(h.summary.avgDurationSeconds - (120 + 10 + 10) / 3) < 1e-9);
  assert.equal(h.summary.openGaps, 0);
});

test("asks reales: mínimo de asks por token, ignora outcomePrices y precios inválidos", async () => {
  const gamma = [
    { id: 1, question: "a", outcomePrices: '["0.5","0.5"]', clobTokenIds: '["y1","n1"]', events: [{ title: "E" }] },
    { id: 2, question: "b", clobTokenIds: '["y2","n2"]' },          // sin libro del NO
    { id: 3, question: "c", clobTokenIds: '["y3","n3"]' },          // ask >= 1
    { id: 4, question: "d" },                                       // sin tokens
  ];
  const books = [
    { asset_id: "y1", asks: [{ price: "0.999", size: "5" }, { price: "0.48", size: "1" }, { price: "0.52", size: "9" }] },
    { asset_id: "n1", asks: [{ price: "0.55", size: "1" }, { price: "0.51", size: "2" }] },
    { asset_id: "y2", asks: [{ price: "0.4", size: "1" }] },
    { asset_id: "n2", asks: [] },
    { asset_id: "y3", asks: [{ price: "1", size: "1" }] },
    { asset_id: "n3", asks: [{ price: "0.1", size: "1" }] },
  ];
  assert.equal(candidatesFromGamma(gamma).length, 3);
  const asks = bestAsks(books);
  assert.equal(asks.get("y1"), 0.48);
  const priced = priceCandidates(candidatesFromGamma(gamma), asks);
  assert.equal(priced.length, 1);
  assert.equal(priced[0].event, "E");
  assert.ok(Math.abs(priced[0].sum - 0.99) < 1e-9);
  assert.ok(Math.abs(priced[0].margin - 1) < 1e-9);
  const r = await fetchPricedMarkets({ fetchGammaFn: async () => gamma, postBooksFn: async () => books });
  assert.equal(r.stats.priced, 1);
});

test("duración con milisegundos, timestamps de respuesta y muestras", async () => {
  const db = (await openTestDb(":memory:"));
  const t0 = Date.UTC(2026, 11, 10, 15, 0, 0, 123);
  const r = (sum) => [{ id: "m1", event: "Ev", question: "Q", sum, yesAsk: 0.5, noAsk: sum - 0.5 }];
  (await applyReadings(db, r(1.01), t0 - 2000, { receivedAt: t0 - 1800, intervalMs: 2000 }));
  (await applyReadings(db, r(0.99), t0, { receivedAt: t0 + 210, prevAt: t0 - 2000, intervalMs: 2000 }));
  (await applyReadings(db, r(0.985), t0 + 2004, { receivedAt: t0 + 2200, prevAt: t0, intervalMs: 2000 }));
  (await applyReadings(db, r(1.0), t0 + 4507, { receivedAt: t0 + 4700, prevAt: t0 + 2004, intervalMs: 2000 }));
  const h = (await getHistory(db, t0 + 10000, 1000, { intervalMs: 2000 }));
  const row = h.rows[0];
  assert.equal(row.durationMs, 4507);
  assert.equal(row.durationSeconds, 4.507);
  assert.equal(row.openedReceivedAt, t0 + 210);
  assert.equal(row.closedReceivedAt, t0 + 4700);
  assert.equal(row.prevSampleAt, t0 - 2000);
  assert.equal(row.samples, 2);
  assert.equal(row.lastSeenAt, t0 + 2004);
  assert.equal(row.seenOpenSeconds, 2.004);
  assert.equal(row.minSum, 0.985);
  assert.equal(row.closeSum, 1.0);
  assert.equal(row.openedAtIso, "2026-12-10T10:00:00.123-05:00");
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM gap_samples")).n, 3);
  assert.equal(h.firstGap.id, row.id);
  assert.equal(h.summary.medianReactionSeconds, 4.507);
  assert.equal(h.sampling.uncertaintySeconds, 2);
});

test("mediana", async () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([9, 1, 5]), 5);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([1, NaN, 3]), 2);
});

test("agrupación por día en America/Bogota (UTC-5)", async () => {
  // 2026-12-10 04:59:59 UTC = 2026-12-09 23:59:59 Bogotá; 05:00:00 UTC = 2026-12-10 00:00 Bogotá
  const a = Date.UTC(2026, 11, 10, 4, 59, 59);
  const b = Date.UTC(2026, 11, 10, 5, 0, 0);
  assert.equal(bogotaDay(a), "2026-12-09");
  assert.equal(bogotaDay(b), "2026-12-10");
  assert.equal(bogotaIso(b), "2026-12-10T00:00:00.000-05:00");
  const days = groupByDay([
    { openedAt: a, open: false, durationMs: 10000 },
    { openedAt: b, open: false, durationMs: 4000 },
    { openedAt: b + 1000, open: false, durationMs: 8000 },
    { openedAt: b + 2000, open: true, durationMs: 99000 },
  ]);
  assert.deepEqual(days.map((d) => d.day), ["2026-12-10", "2026-12-09"]);
  assert.equal(days[0].count, 3);
  assert.equal(days[0].closedCount, 2);
  assert.equal(days[0].openCount, 1);
  assert.equal(days[0].avgDurationSeconds, 6); // los abiertos no entran en el promedio
  assert.equal(days[1].avgDurationSeconds, 10);
});

test("regla de conclusión", async () => {
  assert.equal(conclude([]).status, "pending");
  assert.equal(conclude([]).telegramSufficient, null);
  assert.equal(conclude([3, 4]).status, "preliminary");
  const yes = conclude([2, 3, 4, 5, 6, 40]); // mediana 4.5, 5/6 = 83 % < 30
  assert.equal(yes.status, "telegram_insufficient");
  assert.equal(yes.telegramSufficient, false);
  assert.match(yes.text, /Telegram no alcanza/);
  const no1 = conclude([2, 3, 4, 40, 50, 60]); // mediana 22, 50 % < 30
  assert.equal(no1.status, "not_met");
  const no2 = conclude([31, 40, 50, 60, 70]); // mediana 50
  assert.equal(no2.status, "not_met");
  assert.equal(conclude([1, 2, 3, 4, 30]).status, "telegram_insufficient"); // 30 no es < 30, pero 4/5 = 80 %
  assert.equal(conclude([1, 2, 3, 30, 30]).status, "not_met"); // 3/5 = 60 %
});

test("migración: tabla vieja conserva filas y gana columnas nuevas", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "radar98-mig-"));
  const file = path.join(dir, "old.sqlite");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE gap_history (id INTEGER PRIMARY KEY AUTOINCREMENT, market_id TEXT NOT NULL, event TEXT NOT NULL, market TEXT NOT NULL,
    sum REAL NOT NULL, margin REAL NOT NULL, min_sum REAL NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, duration_seconds INTEGER);`);
  old.prepare("INSERT INTO gap_history (market_id, event, market, sum, margin, min_sum, opened_at, closed_at, duration_seconds) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("m1", "E", "Q", 0.99, 1, 0.98, 1_700_000_000_000, 1_700_000_031_500, 31);
  old.prepare("INSERT INTO gap_history (market_id, event, market, sum, margin, min_sum, opened_at) VALUES (?,?,?,?,?,?,?)")
    .run("m2", "E", "Q2", 0.97, 3, 0.97, 1_700_000_100_000);
  old.close();
  const db = (await openDb(file));
  const cols = (await db.all("PRAGMA table_info(gap_history)")).map((c) => c.name);
  for (const c of ["duration_ms", "opened_received_at", "closed_received_at", "last_seen_at", "samples", "sample_interval_ms"]) assert.ok(cols.includes(c), c);
  const h = (await getHistory(db, 1_700_000_200_000));
  assert.equal(h.summary.totalGaps, 2);
  const closed = h.rows.find((r) => r.marketId === "m1");
  assert.equal(closed.durationMs, 31500);
  assert.equal(closed.durationSeconds, 31.5);
  assert.equal(h.summary.medianReactionSeconds, 31.5); // el abierto (m2) no entra
  // la máquina sigue funcionando sobre la base migrada y una segunda apertura no duplica columnas
  (await applyReadings(db, [{ id: "m2", event: "E", question: "Q2", sum: 1.01 }], 1_700_000_110_000));
  await db.close();
  const again = (await openDb(file));
  assert.equal((await getHistory(again, 1_700_000_200_000)).summary.closedGaps, 2);
  again.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("getHistory sin huecos: conclusión pendiente y sin primer hueco", async () => {
  const h = (await getHistory((await openTestDb(":memory:")), Date.now(), 1000, { intervalMs: 2000 }));
  assert.equal(h.firstGap, null);
  assert.equal(h.conclusion.status, "pending");
  assert.equal(h.summary.medianReactionSeconds, null);
  assert.deepEqual(h.byDay, []);
  const md = renderLatencia(h, { intervalMs: 2000 });
  assert.match(md, /Aún no se capturó un hueco real/);
  assert.match(md, /pending/);
  assert.doesNotMatch(md, /Telegram no alcanza/);
});

test("rastreador: no solapa lecturas lentas", async () => {
  let inFlight = 0, maxInFlight = 0, calls = 0;
  const db = (await openTestDb(":memory:"));
  const stop = startTracker(db, {
    intervalMs: 20, minGapMs: 5, log: { log() {}, error() {} },
    getMarkets: async () => { calls++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise((r) => setTimeout(r, 60)); inFlight--; return { markets: [] }; },
  });
  await new Promise((r) => setTimeout(r, 300));
  stop();
  assert.equal(maxInFlight, 1);
  assert.ok(calls >= 2 && calls <= 6, `calls=${calls}`);
});

test("lector fresco: Gamma con caché, libros en cada llamada", async () => {
  let g = 0, b = 0;
  const read = createFreshReader({
    gammaTtlMs: 60000,
    fetchGammaFn: async () => { g++; return [{ id: 1, question: "a", clobTokenIds: '["y","n"]' }]; },
    postBooksFn: async () => { b++; return [{ asset_id: "y", asks: [{ price: "0.5" }] }, { asset_id: "n", asks: [{ price: "0.49" }] }]; },
  });
  const r1 = await read();
  await read();
  assert.equal(g, 1);
  assert.equal(b, 2);
  assert.ok(Math.abs(r1.markets[0].sum - 0.99) < 1e-9);
  assert.ok(r1.receivedAt >= r1.requestedAt);
});
