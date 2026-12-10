// Pruebas del ejecutor. NINGUNA prueba hace red: el transporte y (casi siempre) el firmante son dobles.
// La única firma real usa una clave efímera generada en memoria durante la prueba (nunca se guarda ni tiene fondos).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import https from "node:https";
import http from "node:http";
import { openTestDb as openDb } from "./helpers.mjs";
import {
  createExecutor, readExecutorConfig, planOrders, classifyBatch, signLegs, l2Headers, getKillSwitch, tripKillSwitch,
  resetKillSwitch, cumulativeLoss, STATUS, DEFAULTS, EXCHANGES,
} from "../executor.mjs";

const book = (ask, extra = {}) => ({ ask, askSize: 1000, tickSize: 0.01, minOrderSize: 5, negRisk: false, version: null, ...extra });
const reading = (id, yesAsk, noAsk, extra = {}) => ({
  id, event: "Ev " + id, question: "¿Q " + id + "?", yesAsk, noAsk, sum: yesAsk + noAsk,
  yesToken: "1" + String(id).padStart(5, "0"), noToken: "2" + String(id).padStart(5, "0"),
  yesBook: book(yesAsk), noBook: book(noAsk), ...extra,
});
const clock = (t0 = 1_700_000_000_000) => { let t = t0; return () => t++; };
const FAKE = { POLY_API_KEY: "clave-api-de-prueba-no-real", POLY_API_SECRET: Buffer.from("secreto-de-prueba-no-real").toString("base64"), POLY_API_PASSPHRASE: "frase-de-prueba-no-real" };
const ephemeralKey = () => "0x" + crypto.randomBytes(32).toString("hex"); // solo en memoria
const fakeSigner = () => { const calls = []; const fn = async (plan) => { calls.push(plan); return { signerAddress: "0x" + "ab".repeat(20), orders: plan.legs.map((l) => ({ tokenId: l.tokenId, makerAmount: l.makerAmount, takerAmount: l.takerAmount, side: "BUY", signature: "0xfirma" })) }; }; fn.calls = calls; return fn; };
const fakeTransport = (reply) => { const calls = []; const fn = async (req) => { calls.push(req); return typeof reply === "function" ? reply(req) : reply; }; fn.calls = calls; return fn; };
const matched = (id) => ({ success: true, orderID: id, status: "matched", errorMsg: "" });
const rejected = (msg) => ({ success: false, orderID: "", status: "", errorMsg: msg });
const rows = (db) => db.all("SELECT * FROM execution_attempts ORDER BY id");

// Bloquea toda la red del proceso mientras corre fn; cuenta los intentos.
async function withNoNetwork(fn) {
  const orig = { https: https.request, httpsGet: https.get, http: http.request, httpGet: http.get, fetch: globalThis.fetch };
  let calls = 0;
  const boom = () => { calls++; throw new Error("RED PROHIBIDA EN PRUEBAS"); };
  // Única excepción: con RADAR98_TEST_DB=libsql-url la base de prueba (sqld local) se habla por fetch; se deja pasar
  // SOLO ese host. Cualquier otra petición cuenta como red prohibida.
  const dbHost = process.env.RADAR98_TEST_DB === "libsql-url" ? new URL(process.env.RADAR98_TEST_LIBSQL_URL).host : null;
  const fetchGuard = async (input, init) => {
    const u = new URL(typeof input === "string" ? input : input.url ?? String(input));
    if (dbHost && u.host === dbHost) return orig.fetch(input, init);
    return boom();
  };
  https.request = boom; https.get = boom; http.request = boom; http.get = boom; globalThis.fetch = fetchGuard;
  try { await fn(); } finally { https.request = orig.https; https.get = orig.httpsGet; http.request = orig.http; http.get = orig.httpGet; globalThis.fetch = orig.fetch; }
  return calls;
}

test("apagado por defecto: sin variables queda en dry-run, no firma ni publica", async () => {
  const cfg = readExecutorConfig({});
  assert.equal(cfg.live, false);
  assert.equal(cfg.threshold, 0.96);
  assert.equal(cfg.maxStakeUsd, DEFAULTS.maxStakeUsd);
  assert.equal(cfg.maxLossUsd, DEFAULTS.maxLossUsd);
  for (const v of ["0", "true", "yes", "1 ", "on"]) assert.equal(readExecutorConfig({ LIVE_EXECUTION: v }).live, false, `LIVE_EXECUTION=${JSON.stringify(v)} no debe activar`);
  const db = (await openDb(":memory:"));
  const transport = fakeTransport({ status: 200, json: [matched("a"), matched("b")] });
  const signer = fakeSigner();
  const ex = (await createExecutor({ db, env: {}, transport, signer, now: clock() }));
  assert.equal(ex.publicConfig().mode, "dry-run");
  const out = await ex.processReadings([reading(1, 0.45, 0.5)], { detectedAt: 1 });
  assert.equal(out.attempts.length, 1);
  assert.equal(out.attempts[0].status, STATUS.DRY_RUN);
  assert.equal(transport.calls.length, 0, "no publica");
  assert.equal(signer.calls.length, 0, "sin clave no firma");
  const [r] = (await rows(db));
  assert.equal(r.status, "dry-run");
  assert.equal(r.mode, "dry-run");
  assert.match(r.reason, /LIVE_EXECUTION no está en 1/);
  assert.match(r.reason, /POLY_PRIVATE_KEY/);
});

test("dry-run con credenciales: firma localmente pero no publica", async () => {
  const db = (await openDb(":memory:"));
  const transport = fakeTransport({ status: 200, json: [matched("a"), matched("b")] });
  const signer = fakeSigner();
  const ex = (await createExecutor({ db, env: { ...FAKE, POLY_PRIVATE_KEY: ephemeralKey() }, transport, signer, now: clock() }));
  const out = await ex.processReadings([reading(1, 0.45, 0.5)]);
  assert.equal(out.attempts[0].status, STATUS.DRY_RUN);
  assert.equal(signer.calls.length, 1);
  assert.equal(transport.calls.length, 0);
  assert.equal((await rows(db))[0].signed, 1);
  assert.match((await rows(db))[0].reason, /firmadas localmente y descartadas/);
});

test("dry-run no hace red, ni siquiera con firma EIP-712 real (viem)", async () => {
  const db = (await openDb(":memory:"));
  const env = { ...FAKE, POLY_PRIVATE_KEY: ephemeralKey() };
  let out;
  const netCalls = await withNoNetwork(async () => {
    const ex = (await createExecutor({ db, env, now: clock() })); // transporte y firmante REALES
    out = await ex.processReadings([reading(1, 0.45, 0.5), reading(2, 0.4, 0.5)]);
  });
  assert.equal(netCalls, 0);
  assert.deepEqual(out.attempts.map((a) => a.status), [STATUS.DRY_RUN, STATUS.DRY_RUN]);
  assert.ok((await rows(db)).every((r) => r.signed === 1));
});

test("firma EIP-712: dominio CTF/neg risk de la documentación y firmante recuperable", async () => {
  const { recoverTypedDataAddress } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const key = ephemeralKey();
  const env = { POLY_PRIVATE_KEY: key };
  const cfg = readExecutorConfig(env);
  for (const negRisk of [false, true]) {
    const r = reading(1, 0.45, 0.5, { yesBook: book(0.45, { negRisk }), noBook: book(0.5, { negRisk }) });
    const plan = planOrders(r, cfg);
    const s = await signLegs(plan, cfg, env);
    assert.equal(s.domain.verifyingContract, negRisk ? EXCHANGES.negRisk : EXCHANGES.ctf);
    assert.equal(s.domain.chainId, 137);
    assert.equal(s.orders.length, 2);
    const o = s.orders[0];
    assert.equal(o.side, "BUY");
    assert.equal(o.signatureType, 0);
    const types = { Order: [["salt", "uint256"], ["maker", "address"], ["signer", "address"], ["tokenId", "uint256"], ["makerAmount", "uint256"], ["takerAmount", "uint256"], ["side", "uint8"], ["signatureType", "uint8"], ["timestamp", "uint256"], ["metadata", "bytes32"], ["builder", "bytes32"]].map(([name, type]) => ({ name, type })) };
    const addr = await recoverTypedDataAddress({ domain: s.domain, types, primaryType: "Order", signature: o.signature,
      message: { ...o, salt: BigInt(o.salt), tokenId: BigInt(o.tokenId), makerAmount: BigInt(o.makerAmount), takerAmount: BigInt(o.takerAmount), side: 0, timestamp: BigInt(o.timestamp) } });
    assert.equal(addr, privateKeyToAccount(key).address);
    assert.ok(!JSON.stringify(s).includes(key.slice(2)), "la clave no aparece en la salida");
  }
});

test("bloqueo sin credenciales: LIVE_EXECUTION=1 sin llaves no envía nada", async () => {
  for (const env of [
    { LIVE_EXECUTION: "1" },
    { LIVE_EXECUTION: "1", ...FAKE },                                       // falta la clave privada
    { LIVE_EXECUTION: "1", ...FAKE, POLY_PRIVATE_KEY: "no-es-una-clave" },   // formato inválido
    { LIVE_EXECUTION: "1", POLY_PRIVATE_KEY: ephemeralKey(), POLY_API_KEY: "x" }, // faltan secret y passphrase
  ]) {
    const db = (await openDb(":memory:"));
    const transport = fakeTransport({ status: 200, json: [matched("a"), matched("b")] });
    const signer = fakeSigner();
    const ex = (await createExecutor({ db, env, transport, signer, now: clock() }));
    assert.equal(ex.publicConfig().mode, "live-bloqueado");
    const out = await ex.processReadings([reading(1, 0.45, 0.5)]);
    assert.equal(out.attempts[0].status, STATUS.BLOCKED);
    assert.equal(transport.calls.length, 0);
    assert.equal(signer.calls.length, 0);
    assert.match((await rows(db))[0].reason, /faltan credenciales/);
  }
});

test("tope de stake: misma cantidad de tokens por pata y total ≤ tope", async () => {
  const cfg = readExecutorConfig({ EXEC_MAX_STAKE_USD: "5" });
  const p = planOrders(reading(1, 0.45, 0.5), cfg);
  assert.ok(p.ok);
  assert.equal(p.tokens, Math.floor((5 / 0.95) * 100) / 100); // q = presupuesto / suma, a 2 decimales hacia abajo
  assert.equal(p.legs[0].size, p.legs[1].size);
  assert.equal(p.legs[0].takerAmount, p.legs[1].takerAmount);
  assert.ok(p.stakeYes + p.stakeNo <= 5 + 1e-9);
  assert.ok(Math.abs(p.stakeYes - p.tokens * 0.45) < 1e-6);
  assert.ok(Math.abs(p.stakeNo - p.tokens * 0.5) < 1e-6);
  assert.equal(p.legs[0].makerAmount, String(Math.round(p.stakeYes * 1e6)));
  // tope absurdo en la variable → se ignora y queda el valor por defecto; tope bajo → bloquea por tamaño mínimo
  assert.equal(readExecutorConfig({ EXEC_MAX_STAKE_USD: "999999" }).maxStakeUsd, DEFAULTS.maxStakeUsd);
  const tiny = planOrders(reading(1, 0.45, 0.5), readExecutorConfig({ EXEC_MAX_STAKE_USD: "1" }));
  assert.equal(tiny.ok, false);
  assert.match(tiny.reason, /tamaño mínimo/);
  // la liquidez del mejor ask también limita
  const thin = planOrders(reading(1, 0.45, 0.5, { noBook: book(0.5, { askSize: 6 }) }), readExecutorConfig({ EXEC_MAX_STAKE_USD: "100" }));
  assert.equal(thin.tokens, 6);
});

test("tope de stake se respeta en el envío real (doble de transporte)", async () => {
  const db = (await openDb(":memory:"));
  const transport = fakeTransport({ status: 200, json: [matched("0xaaa"), matched("0xbbb")] });
  const signer = fakeSigner();
  const ex = (await createExecutor({ db, env: { LIVE_EXECUTION: "1", ...FAKE, POLY_PRIVATE_KEY: ephemeralKey(), EXEC_MAX_STAKE_USD: "8" }, transport, signer, now: clock() }));
  const out = await ex.processReadings([reading(1, 0.45, 0.5)], { detectedAt: 1_700_000_000_000 });
  assert.equal(out.attempts[0].status, STATUS.SENT);
  assert.equal(transport.calls.length, 1, "las dos patas en un solo POST /orders");
  const req = transport.calls[0];
  assert.equal(req.path, "/orders");
  const body = JSON.parse(req.body);
  assert.equal(body.length, 2);
  assert.ok(body.every((b) => b.orderType === "FOK" && b.owner === FAKE.POLY_API_KEY));
  const usd = body.reduce((a, b) => a + Number(b.order.makerAmount) / 1e6, 0);
  assert.ok(usd <= 8 + 1e-9);
  assert.equal(body[0].order.takerAmount, body[1].order.takerAmount);
  const r = (await rows(db))[0];
  assert.equal(r.status, "enviado");
  assert.equal(r.yes_order_id, "0xaaa");
  assert.equal(r.no_order_id, "0xbbb");
  assert.equal(r.exposure_open, 0);
  assert.ok(r.latency_ms >= 0);
});

test("cabeceras L2: HMAC-SHA256 url-safe con timestamp + método + ruta + cuerpo", async () => {
  const h = l2Headers({ address: "0xabc", apiKey: "k", secret: FAKE.POLY_API_SECRET, passphrase: "p", method: "post", path: "/orders", body: "[]", ts: 1700000000 });
  const expected = crypto.createHmac("sha256", Buffer.from(FAKE.POLY_API_SECRET, "base64")).update("1700000000POST/orders[]").digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
  assert.equal(h.POLY_SIGNATURE, expected);
  assert.deepEqual(Object.keys(h).sort(), ["POLY_ADDRESS", "POLY_API_KEY", "POLY_PASSPHRASE", "POLY_SIGNATURE", "POLY_TIMESTAMP"]);
});

test("kill switch por pérdida máxima: bloquea al alcanzar el máximo y con el peor caso", async () => {
  const db = (await openDb(":memory:"));
  const transport = fakeTransport({ status: 200, json: [matched("a"), matched("b")] });
  const ex = (await createExecutor({ db, env: { LIVE_EXECUTION: "1", ...FAKE, POLY_PRIVATE_KEY: ephemeralKey(), EXEC_MAX_LOSS_USD: "3" }, transport, signer: fakeSigner(), now: clock() }));
  // peor caso de esta operación (≈2,6 USD de la pata NO) + pérdida previa superaría 3 → bloqueado sin enviar
  (await db.run("INSERT INTO execution_attempts (created_at, market_id, event, market, yes_ask, no_ask, sum, threshold, max_stake, mode, status, reason, loss_usd, detected_at, episode_open) VALUES (1,'x','e','m',0.4,0.5,0.9,0.96,5,'live','parcial','prueba',1.0,1,0)"));
  let out = await ex.processReadings([reading(1, 0.45, 0.5)]);
  assert.equal(out.attempts[0].status, STATUS.BLOCKED);
  assert.match(out.attempts[0].reason, /superaría la pérdida máxima/);
  assert.equal(transport.calls.length, 0);
  // pérdida acumulada ≥ máximo → se activa el kill switch y todo queda bloqueado
  (await db.run("UPDATE execution_attempts SET loss_usd = 3.5 WHERE market_id = 'x'"));
  out = await ex.processReadings([reading(2, 0.4, 0.5)]);
  assert.equal(out.attempts[0].status, STATUS.BLOCKED);
  assert.equal((await getKillSwitch(db)).active, true);
  assert.match((await getKillSwitch(db)).reason, /pérdida acumulada/);
  out = await ex.processReadings([reading(3, 0.4, 0.5)]);
  assert.match(out.attempts[0].reason, /kill switch activo/);
  assert.equal(transport.calls.length, 0);
});

test("kill switch forzado por variable y rearme manual", async () => {
  const db = (await openDb(":memory:"));
  let ex = (await createExecutor({ db, env: { EXEC_KILL_SWITCH: "1" }, transport: fakeTransport({}), signer: fakeSigner(), now: clock() }));
  let out = await ex.processReadings([reading(1, 0.45, 0.5)]);
  assert.match(out.attempts[0].reason, /EXEC_KILL_SWITCH=1/);
  (await tripKillSwitch(db, "prueba"));
  assert.equal((await getKillSwitch(db)).active, true);
  (await resetKillSwitch(db, "revisado en prueba"));
  assert.equal((await getKillSwitch(db)).active, false);
});

test("pata parcial: una entra y la otra no → 'parcial', exposición abierta y kill switch", async () => {
  const db = (await openDb(":memory:"));
  const transport = fakeTransport({ status: 200, json: [matched("0xyes"), rejected("order couldn't be fully filled")] });
  const ex = (await createExecutor({ db, env: { LIVE_EXECUTION: "1", ...FAKE, POLY_PRIVATE_KEY: ephemeralKey() }, transport, signer: fakeSigner(), now: clock() }));
  let out = await ex.processReadings([reading(1, 0.45, 0.5)]);
  assert.equal(out.attempts[0].status, STATUS.PARTIAL);
  const r = (await rows(db))[0];
  assert.equal(r.status, "parcial");
  assert.equal(r.exposure_open, 1);
  assert.equal(r.yes_order_id, "0xyes");
  assert.match(r.no_result, /rechazada/);
  assert.ok(Math.abs(r.loss_usd - r.stake_yes) < 1e-9, "cuenta como pérdida el peor caso de la pata llena");
  assert.equal((await getKillSwitch(db)).active, true);
  // las siguientes oportunidades quedan bloqueadas sin red
  out = await ex.processReadings([reading(2, 0.4, 0.5)]);
  assert.equal(out.attempts[0].status, STATUS.BLOCKED);
  assert.equal(transport.calls.length, 1);
});

test("clasificación: rechazo limpio, resultado desconocido y 'delayed'", async () => {
  const plan = { stakeYes: 2, stakeNo: 3, netProfit: 0.1 };
  assert.equal(classifyBatch({ status: 400, json: { error: "x" } }, plan).status, STATUS.FAILED);
  assert.equal(classifyBatch({ status: 400, json: { error: "x" } }, plan).ambiguous, false);
  const timeout = classifyBatch({ error: "timeout" }, plan);
  assert.equal(timeout.ambiguous, true);
  assert.equal(timeout.loss, 3);
  assert.equal(classifyBatch({ status: 200, json: [rejected("a"), rejected("b")] }, plan).status, STATUS.FAILED);
  const delayed = classifyBatch({ status: 200, json: [matched("1"), { success: true, orderID: "2", status: "delayed" }] }, plan);
  assert.equal(delayed.status, STATUS.PARTIAL);
  assert.equal(delayed.loss, 5);
  assert.equal(classifyBatch({ status: 200, json: [{ ok: true, orderId: "1", status: "matched" }, { ok: true, orderId: "2", status: "matched" }] }, plan).status, STATUS.SENT);
});

test("error de red en envío real → 'fallido', exposición desconocida y kill switch", async () => {
  const db = (await openDb(":memory:"));
  const transport = async () => { throw new Error("socket hang up"); };
  const ex = (await createExecutor({ db, env: { LIVE_EXECUTION: "1", ...FAKE, POLY_PRIVATE_KEY: ephemeralKey() }, transport, signer: fakeSigner(), now: clock() }));
  const out = await ex.processReadings([reading(1, 0.45, 0.5)]);
  assert.equal(out.attempts[0].status, STATUS.FAILED);
  assert.equal((await rows(db))[0].exposure_open, 1);
  assert.equal((await getKillSwitch(db)).active, true);
});

test("registro de intentos: un intento por apertura, campos completos y sin secretos", async () => {
  const db = (await openDb(":memory:"));
  const key = ephemeralKey();
  const env = { LIVE_EXECUTION: "1", ...FAKE, POLY_PRIVATE_KEY: key };
  const ex = (await createExecutor({ db, env, transport: fakeTransport({ status: 200, json: [matched("0x1"), matched("0x2")] }), signer: fakeSigner(), now: clock() }));
  await ex.processReadings([reading(1, 0.45, 0.5), reading(2, 0.5, 0.49)]); // 2 está sobre el umbral
  let out = await ex.processReadings([reading(1, 0.45, 0.5)]);
  assert.equal(out.skippedOpen, 1, "no repite mientras sigue bajo el umbral");
  out = await ex.processReadings([reading(1, 0.5, 0.5)]);
  assert.equal(out.rearmed, 1);
  await ex.processReadings([reading(1, 0.44, 0.5)]);
  const all = (await rows(db));
  assert.equal(all.length, 2);
  for (const r of all) {
    for (const k of ["created_at", "market_id", "sum", "stake_yes", "stake_no", "status", "reason", "yes_order_id", "no_order_id", "detected_at"]) assert.ok(r[k] != null, k);
  }
  const dump = JSON.stringify(all) + JSON.stringify((await ex.view())) + JSON.stringify((await db.all("SELECT * FROM executor_state")));
  for (const secret of [key, key.slice(2), FAKE.POLY_API_KEY, FAKE.POLY_API_SECRET, FAKE.POLY_API_PASSPHRASE]) assert.ok(!dump.includes(secret), "secreto filtrado");
  const pc = (await ex.view()).config;
  assert.equal(pc.credentials.POLY_PRIVATE_KEY, true);
  assert.equal(pc.mode, "live");
});

test("bloqueos de datos: sin libro, mercado V2 y sin ganancia neta", async () => {
  const db = (await openDb(":memory:"));
  const ex = (await createExecutor({ db, env: {}, transport: fakeTransport({}), signer: fakeSigner(), now: clock() }));
  const out = await ex.processReadings([
    reading(1, 0.45, 0.5, { yesBook: null }),
    reading(2, 0.45, 0.5, { version: "v2" }),
  ]);
  assert.deepEqual(out.attempts.map((a) => a.status), [STATUS.BLOCKED, STATUS.BLOCKED]);
  const db2 = (await openDb(":memory:"));
  const ex2 = (await createExecutor({ db: db2, env: { EXEC_THRESHOLD: "1" }, transport: fakeTransport({}), signer: fakeSigner(), now: clock() }));
  const thin = reading(3, 0.497, 0.5, { yesBook: book(0.497, { tickSize: 0.001 }), noBook: book(0.5, { tickSize: 0.001 }) });
  const o2 = await ex2.processReadings([thin]);
  assert.equal(o2.attempts[0].status, STATUS.BLOCKED);
  assert.match(o2.attempts[0].reason, /sin ganancia neta/);
  assert.equal((await cumulativeLoss(db)), 0);
});

test("clob.bookInfo: tick, tamaño mínimo, neg_risk y liquidez en el mejor ask", async () => {
  const { bookInfo } = await import("../clob.mjs");
  const m = bookInfo([{ asset_id: "9", asks: [{ price: "0.52", size: "10" }, { price: "0.50", size: "7" }, { price: "0.50", size: "3" }], tick_size: "0.01", min_order_size: "5", neg_risk: true }]);
  assert.deepEqual(m.get("9"), { ask: 0.5, askSize: 10, tickSize: 0.01, minOrderSize: 5, negRisk: true, version: null });
});

test("envío interrumpido por reinicio activa el kill switch al arrancar", async () => {
  const db = (await openDb(":memory:"));
  (await createExecutor({ db, env: {} }));
  (await db.run("INSERT INTO execution_attempts (created_at, market_id, event, market, yes_ask, no_ask, sum, threshold, max_stake, mode, status, reason, in_flight, detected_at) VALUES (1,'x','e','m',0.4,0.5,0.9,0.96,5,'live','fallido','envío en curso',1,1)"));
  (await createExecutor({ db, env: {} }));
  assert.equal((await getKillSwitch(db)).active, true);
  assert.equal((await rows(db))[0].exposure_open, 1);
});
