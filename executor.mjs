// Ejecutor del arbitraje de dos lados en la CLOB de Polymarket — MODO DE PRUEBA, APAGADO POR DEFECTO.
//
// Qué hace realmente: cuando la suma de los mejores asks SÍ + NO de un mercado baja del umbral, COMPRA las dos
// patas (una orden BUY del token SÍ y una orden BUY del token NO, misma cantidad de tokens q, al precio del mejor
// ask, tipo FOK). No hace ningún "mint"/split on-chain: comprar 1 SÍ + 1 NO equivale a tener un par completo que se
// puede unir (merge) por 1 pUSD/USDC o esperar a la resolución. El merge NO lo hace este módulo.
//
// Atomicidad: las órdenes de la CLOB se firman off-chain (EIP-712) y se publican por HTTP. Dos órdenes NO van en
// una sola transacción on-chain atómica. Este módulo publica las dos patas juntas con POST /orders (lote, máx. 15
// órdenes), pero la CLOB procesa cada orden por separado: una puede llenarse y la otra no. Ese caso se registra como
// "parcial" con exposición abierta y activa el kill switch hasta revisión manual.
//
// Seguridad:
// - Solo publica órdenes si LIVE_EXECUTION=1 Y existen POLY_PRIVATE_KEY, POLY_API_KEY, POLY_API_SECRET y
//   POLY_API_PASSPHRASE en process.env. Si falta cualquiera: intento "bloqueado", sin red.
// - Sin LIVE_EXECUTION=1: "dry-run". Calcula, firma localmente si hay clave (la firma se descarta, no sale del
//   proceso) y registra. No publica nada.
// - Las credenciales se leen solo de process.env en el momento de firmar/enviar. Nunca se guardan en la base, ni se
//   devuelven por la API, ni se escriben en logs.
import crypto from "node:crypto";
import https from "node:https";
import { computeTwoSidedStake, FEE_RATE } from "./simulation.mjs";

export const STATUS = Object.freeze({ BLOCKED: "bloqueado", DRY_RUN: "dry-run", SENT: "enviado", PARTIAL: "parcial", FAILED: "fallido" });
export const CREDENTIAL_VARS = Object.freeze(["POLY_PRIVATE_KEY", "POLY_API_KEY", "POLY_API_SECRET", "POLY_API_PASSPHRASE"]);
export const DEFAULTS = Object.freeze({ threshold: 0.96, maxStakeUsd: 5, maxLossUsd: 10 });
export const HARD_MAX_STAKE_USD = 1000;   // techo absoluto del tope por operación, aunque la variable diga más
export const HARD_MAX_LOSS_USD = 10000;
export const ORDER_TYPE = "FOK";          // Fill or Kill: cada pata se llena entera o no se llena
export const CHAIN_ID = 137;
// Dominios EIP-712 de la documentación de Polymarket ("Place Orders" → "Create the Order Typed Data"), libros CTF.
export const EXCHANGES = Object.freeze({
  ctf: "0xE111180000d2663C0091e4f400237545B87B996B",
  negRisk: "0xe2222d279d744050d28e00520010520000310F59",
});
const ZERO32 = "0x" + "0".repeat(64);
const LIST_LIMIT = 200;
const ORDER_TYPES = {
  Order: [
    { name: "salt", type: "uint256" }, { name: "maker", type: "address" }, { name: "signer", type: "address" },
    { name: "tokenId", type: "uint256" }, { name: "makerAmount", type: "uint256" }, { name: "takerAmount", type: "uint256" },
    { name: "side", type: "uint8" }, { name: "signatureType", type: "uint8" }, { name: "timestamp", type: "uint256" },
    { name: "metadata", type: "bytes32" }, { name: "builder", type: "bytes32" },
  ],
};
// Precisión por tick (documentación "Calculate the Order Amounts"): [decimales de precio, de tamaño, de monto].
const PRECISION = { "0.1": [1, 2, 3], "0.01": [2, 2, 4], "0.005": [3, 2, 5], "0.0025": [4, 2, 6], "0.001": [3, 2, 5], "0.0001": [4, 2, 6] };

// ---------- configuración (sin secretos) ----------

function numEnv(v, def, min, max) {
  if (v == null || String(v).trim() === "") return def;
  const n = Number(v);
  return Number.isFinite(n) && n > min && n <= max ? n : def;
}
const isPrivateKey = (v) => typeof v === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(v.trim());
const isAddress = (v) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v.trim());

// Nombres de las credenciales que faltan o tienen formato inválido. Nunca devuelve valores.
export function missingCredentials(env = process.env) {
  const out = [];
  for (const k of CREDENTIAL_VARS) {
    const v = env[k];
    if (v == null || String(v).trim() === "") out.push(k);
    else if (k === "POLY_PRIVATE_KEY" && !isPrivateKey(String(v))) out.push(k + " (formato inválido)");
  }
  return out;
}

export function readExecutorConfig(env = process.env) {
  const st = env.POLY_SIGNATURE_TYPE == null || env.POLY_SIGNATURE_TYPE === "" ? 0 : Number(env.POLY_SIGNATURE_TYPE);
  return {
    disabled: env.EXECUTOR_DISABLED === "1",
    live: env.LIVE_EXECUTION === "1",          // único interruptor de publicación; cualquier otro valor = dry-run
    forceKill: env.EXEC_KILL_SWITCH === "1",
    threshold: numEnv(env.EXEC_THRESHOLD, DEFAULTS.threshold, 0, 1),
    maxStakeUsd: numEnv(env.EXEC_MAX_STAKE_USD, DEFAULTS.maxStakeUsd, 0, HARD_MAX_STAKE_USD),
    maxLossUsd: numEnv(env.EXEC_MAX_LOSS_USD, DEFAULTS.maxLossUsd, 0, HARD_MAX_LOSS_USD),
    signatureType: Number.isInteger(st) ? st : -1,
    funderAddress: isAddress(env.POLY_FUNDER_ADDRESS) ? env.POLY_FUNDER_ADDRESS.trim() : null, // dirección pública
    clobHost: env.CLOB_HOST || "clob.polymarket.com",
    orderType: ORDER_TYPE,
    feeRate: FEE_RATE,
  };
}

// Lo que se puede mostrar en la API/UI: solo banderas y nombres de variables.
export function publicConfig(cfg, env = process.env) {
  const missing = missingCredentials(env);
  const credentials = Object.fromEntries(CREDENTIAL_VARS.map((k) => [k, !missing.some((m) => m.startsWith(k))]));
  return {
    disabled: cfg.disabled, live: cfg.live, forceKill: cfg.forceKill,
    mode: cfg.disabled ? "desactivado" : cfg.live ? (missing.length ? "live-bloqueado" : "live") : "dry-run",
    liveVariable: "LIVE_EXECUTION",
    threshold: cfg.threshold, maxStakeUsd: cfg.maxStakeUsd, maxLossUsd: cfg.maxLossUsd,
    orderType: cfg.orderType, signatureType: cfg.signatureType, funderAddressSet: !!cfg.funderAddress,
    feeRate: cfg.feeRate, credentials, missingCredentials: missing,
  };
}

// ---------- base de datos ----------

export async function migrateExecutor(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS execution_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,      -- hora del registro (ms)
      market_id TEXT NOT NULL,
      event TEXT NOT NULL,
      market TEXT NOT NULL,
      yes_token TEXT,
      no_token TEXT,
      yes_ask REAL NOT NULL,
      no_ask REAL NOT NULL,
      sum REAL NOT NULL,
      threshold REAL NOT NULL,
      max_stake REAL NOT NULL,          -- tope por operación vigente
      budget REAL,                      -- presupuesto usado (≤ tope y ≤ liquidez del mejor ask)
      tokens REAL,                      -- q: tokens SÍ = tokens NO
      stake_yes REAL,
      stake_no REAL,
      fee_est REAL,
      net_profit_est REAL,
      mode TEXT NOT NULL,               -- 'dry-run' | 'live'
      status TEXT NOT NULL,             -- 'bloqueado' | 'dry-run' | 'enviado' | 'parcial' | 'fallido'
      reason TEXT NOT NULL,
      signed INTEGER NOT NULL DEFAULT 0,      -- 1 si se firmaron las órdenes (la firma no se guarda)
      yes_order_id TEXT,
      no_order_id TEXT,
      yes_result TEXT,                  -- estado devuelto por la CLOB para la pata SÍ (matched/live/delayed/rechazada)
      no_result TEXT,
      loss_usd REAL NOT NULL DEFAULT 0, -- pérdida (peor caso) que cuenta para el kill switch
      exposure_open INTEGER NOT NULL DEFAULT 0, -- 1 = una pata entró y la otra no (o resultado desconocido); requiere revisión
      in_flight INTEGER NOT NULL DEFAULT 0,     -- 1 mientras el envío está en curso
      reading_at INTEGER,
      detected_at INTEGER NOT NULL,
      calculated_at INTEGER,
      sent_at INTEGER,
      finished_at INTEGER,
      latency_ms INTEGER,               -- sent_at - detected_at
      episode_open INTEGER NOT NULL DEFAULT 1,
      is_test INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_exec_market ON execution_attempts(market_id, episode_open);
    CREATE INDEX IF NOT EXISTS idx_exec_created ON execution_attempts(created_at);
    CREATE INDEX IF NOT EXISTS idx_exec_episode_open ON execution_attempts(market_id) WHERE episode_open = 1;
    CREATE TABLE IF NOT EXISTS executor_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

// Todas las funciones de base son asíncronas (interfaz de db.mjs: Turso o SQLite local). Si la base falla, lanzan:
// el ejecutor no envía nada sin poder leer el kill switch y registrar el intento (falla cerrado).
async function getState(db, key) {
  const r = await db.get("SELECT value, updated_at FROM executor_state WHERE key = ?", [key]);
  if (!r) return null;
  try { return { value: JSON.parse(r.value), updatedAt: r.updated_at }; } catch { return null; }
}
const SET_STATE_SQL = "INSERT INTO executor_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at";
async function setState(db, key, value, at) {
  await db.run(SET_STATE_SQL, [key, JSON.stringify(value), at]);
}

export async function getKillSwitch(db) {
  const s = await getState(db, "kill_switch");
  return s && s.value?.active ? { active: true, reason: String(s.value.reason || ""), at: s.updatedAt } : { active: false, reason: null, at: s?.updatedAt ?? null };
}
export async function tripKillSwitch(db, reason, at = Date.now()) {
  const cur = await getKillSwitch(db);
  if (cur.active) return cur;
  await setState(db, "kill_switch", { active: true, reason }, at);
  console.warn("[ejecutor] KILL SWITCH ACTIVADO:", reason);
  return await getKillSwitch(db);
}
// Solo desde el script de mantenimiento (no hay endpoint HTTP). Marca las exposiciones como revisadas.
export async function resetKillSwitch(db, note, at = Date.now()) {
  await db.batch([ // todo o nada
    { sql: "UPDATE execution_attempts SET exposure_open = 0, in_flight = 0, reason = reason || ' | revisado: ' || ? WHERE exposure_open = 1 OR in_flight = 1", args: [String(note || "sin nota")] },
    { sql: SET_STATE_SQL, args: ["kill_switch", JSON.stringify({ active: false, reason: null, resetNote: String(note || "") }), at] },
  ]);
  return getKillSwitch(db);
}
export const cumulativeLoss = async (db) => Number((await db.get("SELECT COALESCE(SUM(loss_usd), 0) AS l FROM execution_attempts")).l);
const openExposures = async (db) => Number((await db.get("SELECT COUNT(*) AS n FROM execution_attempts WHERE exposure_open = 1")).n);

// ---------- cálculo de las órdenes ----------

function precisionFor(tick) {
  const key = Object.keys(PRECISION).find((k) => Math.abs(Number(k) - tick) < 1e-12);
  return key ? PRECISION[key] : null;
}
const floorTo = (x, d) => Math.floor(x * 10 ** d + 1e-9) / 10 ** d;
const ceilTo = (x, d) => Math.ceil(x * 10 ** d - 1e-9) / 10 ** d;
const units6 = (x) => String(Math.round(x * 1e6));
const onTick = (p, tick) => Math.abs(p / tick - Math.round(p / tick)) < 1e-6;

// Misma cantidad de tokens en ambas patas, igual que la simulación:
//   q = presupuesto / (askSí + askNo); stakeSí = q·askSí; stakeNo = q·askNo
// presupuesto = min(tope por operación, liquidez en el mejor ask de la pata más corta · suma). q se redondea hacia
// abajo a 2 decimales (precisión de tamaño de la CLOB), así el total nunca supera el tope.
export function planOrders(r, cfg) {
  const yb = r.yesBook, nb = r.noBook;
  if (!r.yesToken || !r.noToken || !yb || !nb) return { ok: false, reason: "faltan ids de token o datos del libro" };
  if (r.version === "v2" || yb.version === "v2" || nb.version === "v2") return { ok: false, reason: "mercado Polymarket V2: no soportado por este ejecutor" };
  if (yb.negRisk !== nb.negRisk) return { ok: false, reason: "neg_risk distinto entre patas" };
  const yesAsk = r.yesAsk, noAsk = r.noAsk, sum = yesAsk + noAsk;
  const legsIn = [["yes", r.yesToken, yesAsk, yb], ["no", r.noToken, noAsk, nb]];
  for (const [side, , price, b] of legsIn) {
    if (!b.tickSize || !precisionFor(b.tickSize)) return { ok: false, reason: `tick desconocido en pata ${side}` };
    if (!onTick(price, b.tickSize)) return { ok: false, reason: `precio fuera de tick en pata ${side}` };
  }
  const liquidityTokens = Math.min(Number(yb.askSize) || 0, Number(nb.askSize) || 0);
  const budget = Math.min(cfg.maxStakeUsd, liquidityTokens * sum);
  const tokens = floorTo(budget / sum, 2);
  const minSize = Math.max(Number(yb.minOrderSize) || 0, Number(nb.minOrderSize) || 0);
  if (!(tokens > 0)) return { ok: false, reason: "sin liquidez en el mejor ask" };
  if (tokens < minSize) return { ok: false, reason: `q=${tokens} tokens < tamaño mínimo ${minSize} (tope ${cfg.maxStakeUsd} USD o liquidez insuficiente)` };
  const legs = legsIn.map(([side, tokenId, price, b]) => {
    const [, , amountDec] = precisionFor(b.tickSize);
    const usd = floorTo(ceilTo(price * tokens, amountDec + 4), amountDec);
    return { side, tokenId: String(tokenId), price, size: tokens, usd, makerAmount: units6(usd), takerAmount: units6(tokens), negRisk: !!b.negRisk };
  });
  const stakeYes = legs[0].usd, stakeNo = legs[1].usd;
  if (stakeYes + stakeNo > cfg.maxStakeUsd + 1e-9) return { ok: false, reason: "el stake supera el tope por operación" };
  const est = computeTwoSidedStake({ yesAsk, noAsk, budget: tokens * sum, feeRate: cfg.feeRate });
  return { ok: true, sum, budget: tokens * sum, tokens, stakeYes, stakeNo, fee: est.fee, netProfit: est.netProfit, legs, negRisk: legs[0].negRisk };
}

// ---------- firma (local) y envío ----------

// Firma EIP-712 de cada pata con viem. Solo EOA (0), Proxy (1) y Safe (2). Devuelve el cuerpo de POST /orders
// SIN el campo owner (lo agrega quien publica). Nunca devuelve la clave.
export async function signLegs(plan, cfg, env = process.env, { nowMs = Date.now } = {}) {
  const { privateKeyToAccount } = await import("viem/accounts");
  const raw = String(env.POLY_PRIVATE_KEY || "").trim();
  const account = privateKeyToAccount(raw.startsWith("0x") ? raw : "0x" + raw);
  const sigType = cfg.signatureType;
  const maker = sigType === 0 ? account.address : cfg.funderAddress;
  const domain = { name: "Polymarket CTF Exchange", version: "2", chainId: CHAIN_ID, verifyingContract: plan.negRisk ? EXCHANGES.negRisk : EXCHANGES.ctf };
  const out = [];
  for (const leg of plan.legs) {
    const salt = crypto.randomInt(1, 2 ** 31 - 1);
    const timestamp = String(nowMs());
    const message = {
      salt: BigInt(salt), maker, signer: account.address, tokenId: BigInt(leg.tokenId),
      makerAmount: BigInt(leg.makerAmount), takerAmount: BigInt(leg.takerAmount), side: 0, signatureType: sigType,
      timestamp: BigInt(timestamp), metadata: ZERO32, builder: ZERO32,
    };
    const signature = await account.signTypedData({ domain, types: ORDER_TYPES, primaryType: "Order", message });
    out.push({
      maker, signer: account.address, tokenId: leg.tokenId, makerAmount: leg.makerAmount, takerAmount: leg.takerAmount,
      side: "BUY", expiration: "0", timestamp, metadata: ZERO32, builder: ZERO32, signature, salt, signatureType: sigType,
    });
  }
  return { signerAddress: account.address, domain, orders: out };
}

// Cabeceras L2 (documentación "Authentication"): HMAC-SHA256(base64Decode(secret), ts + MÉTODO + ruta + cuerpo)
// codificado en base64 url-safe con relleno.
export function l2Headers({ address, apiKey, secret, passphrase, method, path, body, ts = Math.floor(Date.now() / 1000) }) {
  const msg = String(ts) + method.toUpperCase() + path + (body ?? "");
  const sig = crypto.createHmac("sha256", Buffer.from(secret, "base64")).update(msg).digest("base64").replace(/\+/g, "-").replace(/\//g, "_");
  return { POLY_ADDRESS: address, POLY_SIGNATURE: sig, POLY_TIMESTAMP: String(ts), POLY_API_KEY: apiKey, POLY_PASSPHRASE: passphrase };
}

// Transporte real: POST https://<CLOB_HOST>/orders. Solo se usa con LIVE_EXECUTION=1 y credenciales completas.
export function httpsTransport({ hostname, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, path, method: "POST", headers: { ...headers, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "User-Agent": "Radar98/1.0" } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode || 0, json, text: text.slice(0, 500) });
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// Quita de un texto cualquier valor de credencial (defensa extra antes de guardar mensajes de error).
function redact(text, env) {
  let s = String(text ?? "");
  for (const k of CREDENTIAL_VARS) { const v = env[k]; if (v && String(v).trim().length >= 6) s = s.split(String(v).trim()).join("[redactado]"); }
  return s.replace(/0x[0-9a-fA-F]{64,}/g, "[hex redactado]").slice(0, 300);
}

// Interpreta la respuesta de POST /orders (formato API: success/orderID/status; formato SDK: ok/orderId).
export function classifyBatch(resp, plan) {
  const worst = Math.max(plan.stakeYes, plan.stakeNo);
  if (!resp || resp.error) return { status: STATUS.FAILED, ambiguous: true, reason: "sin respuesta de la CLOB: el resultado es desconocido", legs: [], loss: worst };
  if (resp.status >= 500 || resp.status === 0) return { status: STATUS.FAILED, ambiguous: true, reason: `CLOB ${resp.status}: resultado desconocido`, legs: [], loss: worst };
  if (resp.status >= 400) return { status: STATUS.FAILED, ambiguous: false, reason: `CLOB ${resp.status}: lote rechazado`, legs: [], loss: 0 };
  const arr = Array.isArray(resp.json) ? resp.json : null;
  if (!arr || arr.length !== 2) return { status: STATUS.FAILED, ambiguous: true, reason: "respuesta inesperada de la CLOB", legs: [], loss: worst };
  const legs = arr.map((x) => {
    const ok = x?.success === true || x?.ok === true;
    const id = String(x?.orderID ?? x?.orderId ?? "") || null;
    const st = String(x?.status ?? "");
    const filled = ok && st === "matched";
    const rejected = !ok || (!id && !filled);
    return { orderId: id, result: filled ? "matched" : rejected ? "rechazada" + (x?.errorMsg ? ": " + String(x.errorMsg).slice(0, 120) : "") : st || "desconocido", filled, uncertain: !filled && !rejected };
  });
  const stakes = [plan.stakeYes, plan.stakeNo];
  const filledN = legs.filter((l) => l.filled).length;
  const uncertainN = legs.filter((l) => l.uncertain).length;
  if (filledN === 2) return { status: STATUS.SENT, ambiguous: false, reason: "las dos patas se llenaron (FOK)", legs, loss: Math.max(0, -plan.netProfit) };
  if (filledN === 0 && uncertainN === 0) return { status: STATUS.FAILED, ambiguous: false, reason: "ninguna pata se llenó", legs, loss: 0 };
  const exposed = legs.reduce((a, l, i) => a + (l.filled || l.uncertain ? stakes[i] : 0), 0);
  return { status: STATUS.PARTIAL, ambiguous: true, reason: `pata parcial: ${filledN} llena(s), ${uncertainN} sin confirmar; exposición abierta`, legs, loss: exposed };
}

// ---------- ejecutor ----------

// createExecutor({ db, env, transport, signer, now }): transport y signer son inyectables (las pruebas usan dobles).
// Es asíncrono (migra y revisa envíos interrumpidos en la base): const executor = await createExecutor({ db }).
export async function createExecutor({ db, env = process.env, transport = httpsTransport, signer = signLegs, now = Date.now } = {}) {
  await migrateExecutor(db);
  const cfg = readExecutorConfig(env);
  // Un envío interrumpido (reinicio a mitad de un envío real) deja exposición desconocida: se bloquea todo.
  const interrupted = Number((await db.run("UPDATE execution_attempts SET in_flight = 0, exposure_open = 1, status = 'fallido', reason = reason || ' | interrumpido por reinicio' WHERE in_flight = 1")).changes);
  if (interrupted) await tripKillSwitch(db, `${interrupted} envío(s) interrumpido(s) por un reinicio: revisar la cuenta`, now());
  // Freno en memoria: si la base falla DESPUÉS de publicar órdenes (no se pudo guardar el resultado), este proceso
  // no vuelve a enviar nada hasta reiniciar y revisar (la fila queda con in_flight = 1 y al reiniciar activa el kill switch).
  let storageLatch = null;

  const openSql = "SELECT DISTINCT market_id FROM execution_attempts WHERE episode_open = 1";
  const rearmSql = "UPDATE execution_attempts SET episode_open = 0 WHERE market_id = ? AND episode_open = 1";
  const insert = (`INSERT INTO execution_attempts (created_at, market_id, event, market, yes_token, no_token, yes_ask, no_ask, sum, threshold,
    max_stake, budget, tokens, stake_yes, stake_no, fee_est, net_profit_est, mode, status, reason, signed, in_flight, reading_at, detected_at, calculated_at, is_test)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const finish = `UPDATE execution_attempts SET status = ?, reason = ?, yes_order_id = ?, no_order_id = ?, yes_result = ?, no_result = ?,
    loss_usd = ?, exposure_open = ?, in_flight = 0, sent_at = ?, finished_at = ?, latency_ms = ? WHERE id = ?`;

  async function record(r, meta, plan, status, reason, { signed = 0, inFlight = 0, calculatedAt = null } = {}) {
    const res = await db.run(insert, [now(), String(r.id), String(r.event ?? ""), String(r.question ?? r.market ?? ""), r.yesToken ?? null, r.noToken ?? null,
      r.yesAsk, r.noAsk, r.sum, cfg.threshold, cfg.maxStakeUsd, plan?.budget ?? null, plan?.tokens ?? null, plan?.stakeYes ?? null, plan?.stakeNo ?? null,
      plan?.fee ?? null, plan?.netProfit ?? null, cfg.live ? "live" : "dry-run", status, reason, signed, inFlight,
      meta.readingAt ?? null, meta.detectedAt, calculatedAt, meta.isTest ? 1 : 0]);
    return Number(res.lastInsertRowid);
  }

  async function attempt(r, meta) {
    const blocked = async (reason, plan = null, extra) => ({ id: await record(r, meta, plan, STATUS.BLOCKED, reason, extra), status: STATUS.BLOCKED, reason });
    if (cfg.forceKill) return blocked("kill switch forzado por EXEC_KILL_SWITCH=1");
    if (storageLatch) return blocked("freno en memoria: " + storageLatch);
    const ks = await getKillSwitch(db);
    if (ks.active) return blocked("kill switch activo: " + ks.reason);
    const lossSoFar = await cumulativeLoss(db);
    if (lossSoFar >= cfg.maxLossUsd) {
      await tripKillSwitch(db, `pérdida acumulada ${lossSoFar.toFixed(2)} USD ≥ máximo ${cfg.maxLossUsd} USD`, now());
      return blocked(`pérdida máxima alcanzada (${lossSoFar.toFixed(2)} / ${cfg.maxLossUsd} USD)`);
    }
    const plan = planOrders(r, cfg);
    if (!plan.ok) return blocked(plan.reason);
    const calculatedAt = now();
    if (!(plan.netProfit > 0)) return blocked("sin ganancia neta estimada tras comisión", plan, { calculatedAt });
    const worst = Math.max(plan.stakeYes, plan.stakeNo);
    if (lossSoFar + worst > cfg.maxLossUsd) return blocked(`el peor caso (${worst.toFixed(2)} USD) superaría la pérdida máxima (${lossSoFar.toFixed(2)} + ${worst.toFixed(2)} > ${cfg.maxLossUsd})`, plan, { calculatedAt });
    const missing = missingCredentials(env);

    if (!cfg.live) {
      // DRY-RUN: nunca hay red. Si hay clave válida, se firma localmente y la firma se descarta.
      let signed = 0, note;
      if (!missing.some((m) => m.startsWith("POLY_PRIVATE_KEY")) && [0, 1, 2].includes(cfg.signatureType) && (cfg.signatureType === 0 || cfg.funderAddress)) {
        try { await signer(plan, cfg, env); signed = 1; note = "órdenes firmadas localmente y descartadas (no se publicaron)"; }
        catch (e) { note = "la firma local falló: " + redact(e?.message || e, env); }
      } else note = "sin firma" + (missing.length ? ` (faltan: ${missing.join(", ")})` : "");
      const reason = `dry-run: LIVE_EXECUTION no está en 1; ${note}`;
      return { id: await record(r, meta, plan, STATUS.DRY_RUN, reason, { signed, calculatedAt }), status: STATUS.DRY_RUN, reason };
    }

    if (missing.length) return blocked(`LIVE_EXECUTION=1 pero faltan credenciales: ${missing.join(", ")}`, plan, { calculatedAt });
    if (![0, 1, 2].includes(cfg.signatureType)) return blocked(`POLY_SIGNATURE_TYPE=${env.POLY_SIGNATURE_TYPE} no soportado (solo 0 EOA, 1 Proxy, 2 Safe)`, plan, { calculatedAt });
    if (cfg.signatureType !== 0 && !cfg.funderAddress) return blocked("POLY_FUNDER_ADDRESS es obligatoria con POLY_SIGNATURE_TYPE 1 o 2", plan, { calculatedAt });

    // LIVE: firmar las dos patas y publicarlas juntas en un solo POST /orders.
    let signedBody;
    try { signedBody = await signer(plan, cfg, env); }
    catch (e) { return blocked("la firma falló: " + redact(e?.message || e, env), plan, { calculatedAt }); }
    // El intento queda registrado (in_flight = 1) ANTES de publicar: si la base no responde, no se envía nada.
    const id = await record(r, meta, plan, STATUS.FAILED, "envío en curso", { signed: 1, inFlight: 1, calculatedAt });
    const apiKey = String(env.POLY_API_KEY).trim();
    const body = JSON.stringify(signedBody.orders.map((order) => ({ order, owner: apiKey, orderType: cfg.orderType, deferExec: false, postOnly: false })));
    const headers = l2Headers({ address: signedBody.signerAddress, apiKey, secret: String(env.POLY_API_SECRET).trim(), passphrase: String(env.POLY_API_PASSPHRASE).trim(), method: "POST", path: "/orders", body });
    const sentAt = now();
    let resp;
    try { resp = await transport({ hostname: cfg.clobHost, path: "/orders", headers, body }); }
    catch (e) { resp = { error: redact(e?.message || e, env) }; }
    const c = classifyBatch(resp, plan);
    const finishedAt = now();
    const reason = redact(c.reason + (resp?.error ? ` (${resp.error})` : ""), env);
    try {
      await db.run(finish, [c.status, reason, c.legs[0]?.orderId ?? null, c.legs[1]?.orderId ?? null, c.legs[0]?.result ?? null, c.legs[1]?.result ?? null,
        c.loss, c.ambiguous ? 1 : 0, sentAt, finishedAt, sentAt - meta.detectedAt, id]);
      if (c.ambiguous) await tripKillSwitch(db, `intento #${id}: ${c.reason}`, finishedAt);
      if (await cumulativeLoss(db) >= cfg.maxLossUsd) await tripKillSwitch(db, `pérdida acumulada ≥ máximo ${cfg.maxLossUsd} USD`, finishedAt);
    } catch (e) {
      storageLatch = `no se pudo guardar el resultado del intento #${id} (${c.status}) tras publicarlo: ${redact(e?.message || e, env)}`;
      console.error("[ejecutor] FRENO EN MEMORIA ACTIVADO:", storageLatch);
      throw e;
    }
    console.log(`[ejecutor] intento #${id} mercado ${r.id}: ${c.status}`);
    return { id, status: c.status, reason };
  }

  let busy = false;
  // Una lectura del rastreador → como máximo un intento por apertura de hueco y por mercado (como la simulación).
  async function processReadings(readings, meta = {}) {
    const out = { attempts: [], rearmed: 0, skippedOpen: 0, skipped: null };
    if (cfg.disabled) { out.skipped = "disabled"; return out; }
    if (busy) { out.skipped = "busy"; return out; }
    busy = true;
    try {
      const m = { readingAt: meta.readingAt ?? now(), detectedAt: meta.detectedAt ?? now(), isTest: !!meta.isTest };
      // Mercados con episodio abierto: una consulta por lectura (no una por mercado); mismo resultado.
      const openSet = new Set((await db.all(openSql)).map((x) => x.market_id));
      for (const r of readings || []) {
        if (!Number.isFinite(r?.sum) || !Number.isFinite(r?.yesAsk) || !Number.isFinite(r?.noAsk)) continue;
        const id = String(r.id);
        if (r.sum >= cfg.threshold) {
          if (openSet.has(id)) { out.rearmed += Number((await db.run(rearmSql, [id])).changes); openSet.delete(id); }
          continue;
        }
        if (openSet.has(id)) { out.skippedOpen++; continue; }
        out.attempts.push(await attempt(r, m));
        openSet.add(id);
      }
    } finally { busy = false; }
    return out;
  }

  return { config: cfg, publicConfig: () => publicConfig(cfg, env), processReadings, view: (limit) => getExecutorView(db, cfg, env, limit) };
}

function rowOut(r) {
  return {
    id: r.id, createdAt: r.created_at, marketId: r.market_id, event: r.event, market: r.market,
    yesAsk: r.yes_ask, noAsk: r.no_ask, sum: r.sum, threshold: r.threshold, maxStake: r.max_stake, budget: r.budget, tokens: r.tokens,
    stakeYes: r.stake_yes, stakeNo: r.stake_no, feeEst: r.fee_est, netProfitEst: r.net_profit_est,
    mode: r.mode, status: r.status, reason: r.reason, signed: !!r.signed,
    yesOrderId: r.yes_order_id, noOrderId: r.no_order_id, yesResult: r.yes_result, noResult: r.no_result,
    lossUsd: r.loss_usd, exposureOpen: !!r.exposure_open, detectedAt: r.detected_at, calculatedAt: r.calculated_at,
    sentAt: r.sent_at, finishedAt: r.finished_at, latencyMs: r.latency_ms, isTest: !!r.is_test,
  };
}

export async function getExecutorView(db, cfg, env = process.env, limit = LIST_LIMIT) {
  const rows = (await db.all("SELECT * FROM execution_attempts ORDER BY created_at DESC, id DESC LIMIT ?", [limit])).map(rowOut);
  const byStatus = Object.fromEntries(Object.values(STATUS).map((s) => [s, 0]));
  for (const r of await db.all("SELECT status, COUNT(*) AS n FROM execution_attempts GROUP BY status")) byStatus[r.status] = r.n;
  return {
    config: publicConfig(cfg, env),
    killSwitch: await getKillSwitch(db),
    summary: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), byStatus, cumulativeLossUsd: await cumulativeLoss(db), maxLossUsd: cfg.maxLossUsd, openExposures: await openExposures(db) },
    rows,
    generatedAt: Date.now(),
  };
}
