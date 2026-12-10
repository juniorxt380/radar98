import test from "node:test";
import assert from "node:assert/strict";
import { openDb, applyReadings, getHistory } from "../gaps.mjs";
import { candidatesFromGamma, bestAsks, priceCandidates, fetchPricedMarkets } from "../clob.mjs";

test("máquina de estados: abre, baja mínimo, cierra con duración", () => {
  const db = openDb(":memory:");
  const t0 = 1_700_000_000_000;
  const r = (sum) => [{ id: "m1", event: "Ev", question: "¿Q?", sum }];
  assert.equal(applyReadings(db, r(1.01), t0).opened, 0);
  assert.equal(applyReadings(db, r(0.99), t0 + 1000).opened, 1);
  assert.equal(applyReadings(db, r(0.97), t0 + 31000).updated, 1);
  assert.equal(applyReadings(db, r(0.98), t0 + 61000).updated, 0);
  applyReadings(db, [], t0 + 91000); // desaparece: sigue abierto
  let h = getHistory(db, t0 + 101000);
  assert.equal(h.rows[0].open, true);
  assert.equal(h.rows[0].durationSeconds, 100);
  assert.equal(h.rows[0].minSum, 0.97);
  assert.equal(applyReadings(db, r(1.0), t0 + 121000).closed, 1);
  h = getHistory(db, t0 + 999999);
  const row = h.rows[0];
  assert.equal(row.open, false);
  assert.equal(row.durationSeconds, 120);
  assert.equal(row.closedAt, t0 + 121000);
  assert.ok(Math.abs(row.margin - 1) < 1e-9);
  assert.equal(row.sum, 0.99);
  // segundo hueco del mismo mercado + otro mercado
  applyReadings(db, r(0.95), t0 + 200000);
  applyReadings(db, [{ id: "m2", event: "E2", question: "Q2", sum: 0.9 }], t0 + 200000);
  applyReadings(db, [...r(1.02), { id: "m2", event: "E2", question: "Q2", sum: 1.1 }], t0 + 210000);
  h = getHistory(db, t0 + 300000);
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
