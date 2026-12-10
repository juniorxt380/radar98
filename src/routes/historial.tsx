import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

export const Route = createFileRoute("/historial")({ component: Historial });

type Row = {
  id: number; marketId: string; event: string; market: string; sum: number; margin: number; minSum: number;
  openedAt: number; closedAt: number | null; open: boolean; durationSeconds: number;
  durationMs?: number; openedAtIso?: string | null; closedAtIso?: string | null; openedReceivedAt?: number | null; samples?: number | null;
};
type Summary = {
  totalGaps: number; openGaps: number; avgDurationSeconds: number; maxDurationSeconds: number;
  topMarket: { marketId: string; market: string; event: string; count: number } | null;
  closedGaps?: number; medianReactionSeconds?: number | null; avgClosedDurationSeconds?: number | null;
};
type Day = { day: string; count: number; closedCount: number; openCount: number; avgDurationSeconds: number | null; medianDurationSeconds: number | null };
type Conclusion = { status: "pending" | "preliminary" | "telegram_insufficient" | "not_met"; text: string; criterion: string; closedCount: number; under30Count: number; under30Share: number | null; medianSeconds: number | null };
type Sampling = { intervalMs: number | null; uncertaintySeconds: number | null; note: string; timezone: string };
type SimRow = {
  id: number; marketId: string; event: string; market: string; yesAsk: number; noAsk: number; sum: number; threshold: number; budget: number; tokens: number;
  stakeYes: number; stakeNo: number; grossProfit: number; feeRate: number; fee: number; netProfit: number; profitable: boolean;
  detectedAt: number; calculatedAt: number | null; sentAt: number | null; calcMs: number | null; latencyMs: number | null; isTest: boolean; stillBelow: boolean;
};
type SimData = {
  settings: { enabled: boolean; threshold: number; maxStake: number }; feeRate: number; simulatedDelayMs: number;
  summary: { total: number; testRows: number; profitable: number; notProfitable: number; totalNetProfit: number; avgLatencyMs: number | null; medianLatencyMs: number | null; maxLatencyMs: number | null };
  rows: SimRow[]; storage?: { mode: "turso" | "file" | "memory"; path: string | null; url?: string | null; fallbackReason?: string | null };
};
type ExecRow = {
  id: number; createdAt: number; marketId: string; event: string; market: string; sum: number; tokens: number | null;
  stakeYes: number | null; stakeNo: number | null; netProfitEst: number | null; mode: "dry-run" | "live";
  status: "bloqueado" | "dry-run" | "enviado" | "parcial" | "fallido"; reason: string; signed: boolean;
  yesOrderId: string | null; noOrderId: string | null; lossUsd: number; exposureOpen: boolean; latencyMs: number | null; isTest: boolean;
};
type ExecData = {
  config: { mode: "desactivado" | "dry-run" | "live-bloqueado" | "live"; live: boolean; forceKill: boolean; threshold: number; maxStakeUsd: number; maxLossUsd: number; orderType: string; credentials: Record<string, boolean>; missingCredentials: string[] };
  killSwitch: { active: boolean; reason: string | null; at: number | null };
  summary: { total: number; byStatus: Record<string, number>; cumulativeLossUsd: number; maxLossUsd: number; openExposures: number };
  rows: ExecRow[];
};
const MODE_LABEL: Record<ExecData["config"]["mode"], string> = {
  "desactivado": "Ejecutor desactivado (EXECUTOR_DISABLED=1)",
  "dry-run": "Ejecución real APAGADA: modo dry-run (LIVE_EXECUTION no está en 1). Calcula y registra; no publica órdenes.",
  "live-bloqueado": "LIVE_EXECUTION=1 pero faltan credenciales: no se publica nada, cada intento queda bloqueado.",
  "live": "Ejecución real ENCENDIDA en el servidor (LIVE_EXECUTION=1 y credenciales presentes).",
};
const money = (x: number) => x.toLocaleString("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type History = { summary: Summary; rows: Row[]; generatedAt: number; byDay?: Day[]; firstGap?: Row | null; conclusion?: Conclusion; sampling?: Sampling };

// Segundos con decimales cuando la duración es corta.
function fmtDur(s: number | null | undefined) {
  if (s == null || !Number.isFinite(s)) return "—";
  if (s < 10) return s.toLocaleString("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (s < 100) return s.toLocaleString("es-CO", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return Math.round(s).toLocaleString("es-CO");
}
const fmtTime = (ms: number) => new Date(ms).toLocaleString("es-CO", { timeZone: "America/Bogota", hour12: false }) + "." + String(ms % 1000).padStart(3, "0");

const STATUS_LABEL: Record<Conclusion["status"], string> = {
  pending: "Pendiente",
  preliminary: "Preliminar",
  telegram_insufficient: "Telegram no alcanza",
  not_met: "Criterio no cumplido",
};

function Historial() {
  const [data, setData] = useState<History | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dir, setDir] = useState<"desc" | "asc">("desc");
  const [sorted, setSorted] = useState(false);
  const [tickAt, setTickAt] = useState(Date.now());

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/history", { cache: "no-store" });
        if (!r.ok) throw new Error("API " + r.status);
        const j = (await r.json()) as History;
        if (alive) { setData(j); setTickAt(Date.now()); setError(null); }
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : "Error"); }
    };
    load();
    const id = setInterval(load, 10000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const [sim, setSim] = useState<SimData | null>(null);
  const [simError, setSimError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/simulations", { cache: "no-store" });
        if (!r.ok) throw new Error("API " + r.status);
        const j = (await r.json()) as SimData;
        if (alive) { setSim(j); setSimError(null); }
      } catch (e) { if (alive) setSimError(e instanceof Error ? e.message : "Error"); }
    };
    load();
    const id = setInterval(load, 10000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  const [exec, setExec] = useState<ExecData | null>(null);
  const [execError, setExecError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/executor", { cache: "no-store" });
        if (!r.ok) throw new Error("API " + r.status);
        const j = (await r.json()) as ExecData;
        if (alive) { setExec(j); setExecError(null); }
      } catch (e) { if (alive) setExecError(e instanceof Error ? e.message : "Error"); }
    };
    load();
    const id = setInterval(load, 10000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Tiempo en vivo para huecos abiertos entre recargas.
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(id); }, []);
  const drift = data ? Math.max(0, (now - tickAt) / 1000) : 0;

  const rows = useMemo(() => {
    const list = (data?.rows ?? []).map(r => ({ ...r, live: r.open ? r.durationSeconds + drift : r.durationSeconds }));
    if (sorted) list.sort((a, b) => dir === "asc" ? a.live - b.live : b.live - a.live);
    return list;
  }, [data, drift, sorted, dir]);

  const s = data?.summary;
  const c = data?.conclusion;
  const first = data?.firstGap;
  const interval = data?.sampling?.intervalMs;
  return (
    <div className="app hist">
      <header>
        <h1>RADAR 98</h1>
        <nav className="nav">
          <Link to="/" activeOptions={{ exact: true }}>Radar</Link>
          <Link to="/historial">Historial</Link>
        </nav>
        <span className="badge">Historial de huecos · suma &lt; 1.00</span>
      </header>
      <main className="full">
        {error && <div className="banner warn">No se pudo cargar el historial: {error}</div>}
        {c && (
          <div className={"conclusion " + c.status}>
            <div><span className="tag">{STATUS_LABEL[c.status]}</span> <b>Conclusión</b></div>
            <p>{c.text}</p>
            <small className="muted">Criterio: {c.criterion}.</small>
          </div>
        )}
        <div className="stats">
          <div className="stat"><span className="muted">Huecos detectados</span><b>{s ? s.totalGaps : "—"}</b>{s && s.openGaps > 0 && <small className="muted">{s.openGaps} abiertos</small>}</div>
          <div className="stat"><span className="muted">Tiempo mediano de reacción disponible</span><b>{s?.medianReactionSeconds != null ? `${fmtDur(s.medianReactionSeconds)} s` : "—"}</b><small className="muted">mediana de {s?.closedGaps ?? 0} huecos cerrados · los abiertos no entran</small></div>
          <div className="stat"><span className="muted">Duración promedio</span><b>{s ? `${fmtDur(s.avgDurationSeconds)} s` : "—"}</b><small className="muted">máxima {s ? `${fmtDur(s.maxDurationSeconds)} s` : "—"} · incluye abiertos</small></div>
          <div className="stat wide"><span className="muted">Mercado con más huecos</span><b title={s?.topMarket?.market}>{s?.topMarket ? s.topMarket.market : "—"}</b>{s?.topMarket && <small className="muted">{s.topMarket.event} · {s.topMarket.count} veces</small>}</div>
        </div>

        <div className="panels">
          <section className="panel">
            <h2>Primer hueco real</h2>
            {!data ? <p className="muted">Cargando…</p> : !first ? (
              <p className="muted">Aún no se capturó un hueco real (suma de asks &lt; 1.00).</p>
            ) : (
              <dl className="kv">
                <dt>Mercado</dt><dd title={first.market}>{first.market.slice(0, 90)} <span className="muted">· {first.event}</span></dd>
                <dt>Apertura</dt><dd>{first.openedAtIso ?? new Date(first.openedAt).toISOString()}</dd>
                {first.openedReceivedAt != null && <><dt>Respuesta CLOB</dt><dd>{fmtTime(first.openedReceivedAt)} <span className="muted">(+{first.openedReceivedAt - first.openedAt} ms)</span></dd></>}
                <dt>Cierre</dt><dd>{first.open ? <span className="live">sigue abierto</span> : first.closedAtIso}</dd>
                <dt>Duración</dt><dd>{fmtDur(first.open ? first.durationSeconds + drift : first.durationSeconds)} s</dd>
                <dt>Suma mínima</dt><dd>{first.minSum.toFixed(4)} <span className="muted">(margen {((1 - first.minSum) * 100).toFixed(2)} %)</span></dd>
              </dl>
            )}
          </section>
          <section className="panel">
            <h2>Huecos por día <span className="muted">(hora de Bogotá)</span></h2>
            {data && (data.byDay?.length ?? 0) === 0 ? <p className="muted">Sin huecos todavía.</p> : (
              <table className="compact">
                <thead><tr><th>Día</th><th>Huecos</th><th>Cerrados</th><th>Duración promedio (s)</th><th>Mediana (s)</th></tr></thead>
                <tbody>
                  {(data?.byDay ?? []).map(d => (
                    <tr key={d.day}><td>{d.day}</td><td>{d.count}</td><td>{d.closedCount}{d.openCount > 0 && <span className="live"> +{d.openCount} abiertos</span>}</td><td>{fmtDur(d.avgDurationSeconds)}</td><td>{fmtDur(d.medianDurationSeconds)}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </div>

        <table>
          <thead>
            <tr>
              <th>Evento</th>
              <th>Mercado</th>
              <th>Suma mínima</th>
              <th className="sortable" onClick={() => { if (!sorted) { setSorted(true); setDir("desc"); } else setDir(dir === "desc" ? "asc" : "desc"); }}>
                Duración (s) {sorted ? (dir === "desc" ? "▼" : "▲") : "↕"}
              </th>
              <th>Hora de apertura</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id} className={r.open ? "green" : ""}>
                <td>{r.event}</td>
                <td>{r.market.slice(0, 80)}</td>
                <td>{(r.minSum * 100).toFixed(2)}¢</td>
                <td>{fmtDur(r.live)}{r.open && <span className="live"> abierto</span>}</td>
                <td title={r.openedAtIso ?? undefined}>{fmtTime(r.openedAt)}</td>
              </tr>
            ))}
            {data && rows.length === 0 && <tr><td colSpan={5} className="muted">Aún no se ha detectado ningún hueco. El servidor revisa los asks de la CLOB cada {interval ? `${fmtDur(interval / 1000)} s` : "pocos segundos"}.</td></tr>}
            {!data && !error && <tr><td colSpan={5} className="muted">Cargando…</td></tr>}
          </tbody>
        </table>
        <p className="muted" style={{ marginTop: 10 }}>
          Los huecos abiertos (en verde) muestran el tiempo transcurrido hasta ahora; el promedio y el máximo los incluyen, la mediana y la tabla por día no.
          {" "}Muestreo cada {interval ? `${fmtDur(interval / 1000)} s` : "—"}: cada duración tiene una incertidumbre de aproximadamente un intervalo, y un hueco que abre y cierra entre dos lecturas no se ve.
        </p>
        <section className="sim-section">
          <h2>Simulación de ejecución</h2>
          {simError && <div className="banner warn">No se pudieron cargar las simulaciones: {simError}</div>}
          <p className="muted note">
            Solo cálculo y registro: no firma órdenes, no usa wallets y no llama a la CLOB.
            {sim ? <> Estado: <b>{sim.settings.enabled ? "activada" : "desactivada"}</b> (se cambia en Ajustes, en la pestaña Radar) · umbral &lt; {sim.settings.threshold.toFixed(2)} · presupuesto {money(sim.settings.maxStake)} USDC · comisión {sim.feeRate} (tasa).</> : " Cargando…"}
            {sim?.storage?.mode === "turso" && <> Base: Turso (persistente).</>}
            {sim?.storage?.mode === "memory" && <> <b>{sim.storage.fallbackReason ? "Turso no respondió al arrancar" : "Sin Turso ni volumen"}: se guarda en memoria y se pierde al reiniciar.</b></>}
          </p>
          {sim && sim.summary.total > 0 && (
            <p className="muted note">
              {sim.summary.total} simulaciones ({sim.summary.profitable} con ganancia neta positiva, {sim.summary.notProfitable} sin ella) · latencia mediana {sim.summary.medianLatencyMs ?? "—"} ms, promedio {sim.summary.avgLatencyMs != null ? sim.summary.avgLatencyMs.toFixed(1) : "—"} ms, máxima {sim.summary.maxLatencyMs ?? "—"} ms.
              {sim.summary.testRows > 0 && <> Incluye {sim.summary.testRows} fila(s) de <b>dato de prueba</b>, no son huecos reales.</>}
            </p>
          )}
          <table>
            <thead>
              <tr>
                <th>Hora de detección</th><th>Mercado</th><th className="num">Suma detectada</th><th className="num">Stake SÍ</th><th className="num">Stake NO</th>
                <th className="num">Tokens por pata</th><th className="num">Ganancia neta (com. {sim?.feeRate ?? 0.02})</th><th className="num">Latencia total (ms)</th>
              </tr>
            </thead>
            <tbody>
              {(sim?.rows ?? []).map(r => (
                <tr key={r.id} className={r.profitable ? "" : "neg"} title={`detección ${r.detectedAt} · cálculo ${r.calculatedAt} (+${r.calcMs} ms) · envío simulado ${r.sentAt}`}>
                  <td>{fmtTime(r.detectedAt)}{r.isTest && <span className="tag-test">dato de prueba</span>}</td>
                  <td>{r.event} · {r.market.slice(0, 60)}</td>
                  <td className="num">{r.sum.toFixed(4)}</td>
                  <td className="num">{money(r.stakeYes)}</td>
                  <td className="num">{money(r.stakeNo)}</td>
                  <td className="num">{r.tokens.toFixed(2)}</td>
                  <td className="num">{money(r.netProfit)}{!r.profitable && " (no positiva)"}</td>
                  <td className="num">{r.latencyMs ?? "—"}</td>
                </tr>
              ))}
              {sim && sim.rows.length === 0 && <tr><td colSpan={8} className="muted">{sim.settings.enabled ? `Aún no hay simulaciones: ningún mercado ha bajado de ${sim.settings.threshold.toFixed(2)} desde que se activó.` : "No hay simulaciones. La simulación está desactivada; actívala en Ajustes."}</td></tr>}
              {!sim && !simError && <tr><td colSpan={8} className="muted">Cargando…</td></tr>}
            </tbody>
          </table>
          <p className="muted note">
            Stake: misma cantidad de tokens SÍ y NO (q = presupuesto / suma de asks; stake SÍ = q · ask SÍ, stake NO = q · ask NO). Ganancia neta = q − (stake SÍ + stake NO) − comisión, con comisión = tasa 0,02 · p · (1 − p) · tokens por pata.
            Latencia total = envío simulado − detección, medida dentro del proceso (sin red ni firma, sin demora artificial: {sim?.simulatedDelayMs ?? 0} ms); una ejecución real sumaría la firma y el envío a la CLOB.
            Una simulación por apertura de hueco bajo el umbral; se rearma cuando la suma vuelve a ser ≥ al umbral. Pasa el cursor sobre una fila para ver los tres timestamps.
          </p>
        </section>
        <section className="sim-section exec-section">
          <h2>Ejecución real (modo de prueba) <span className="muted">· solo lectura</span></h2>
          {execError && <div className="banner warn">No se pudo cargar el ejecutor: {execError}</div>}
          {exec && <div className={"banner " + (exec.config.mode === "live" ? "danger" : "warn")}><b>{MODE_LABEL[exec.config.mode]}</b> Se controla solo con variables de entorno del servidor; no hay botón para activarla desde aquí.</div>}
          {exec?.killSwitch.active && <div className="banner danger"><b>Kill switch activo:</b> {exec.killSwitch.reason}. Nuevas ejecuciones bloqueadas hasta revisión manual (scripts/executor-reset.mjs).</div>}
          {exec && (
            <p className="muted note">
              Umbral &lt; {exec.config.threshold.toFixed(2)} · tope {money(exec.config.maxStakeUsd)} USD por operación · pérdida acumulada {money(exec.summary.cumulativeLossUsd)} / {money(exec.config.maxLossUsd)} USD · órdenes {exec.config.orderType}
              {" "}· credenciales: {Object.entries(exec.config.credentials).map(([k, v]) => `${k} ${v ? "✓" : "✗"}`).join(", ")}
              {exec.summary.openExposures > 0 && <> · <b>{exec.summary.openExposures} exposición(es) abierta(s)</b></>}
              <br />Intentos: {exec.summary.total} ({Object.entries(exec.summary.byStatus).map(([k, v]) => `${k} ${v}`).join(" · ")}).
            </p>
          )}
          <table>
            <thead>
              <tr>
                <th>Hora</th><th>Mercado</th><th className="num">Suma</th><th className="num">Stake SÍ</th><th className="num">Stake NO</th>
                <th className="num">Tokens</th><th>Estado</th><th>Motivo</th><th>Órdenes</th><th className="num">Latencia (ms)</th>
              </tr>
            </thead>
            <tbody>
              {(exec?.rows ?? []).map(r => (
                <tr key={r.id} className={r.exposureOpen || r.status === "parcial" ? "neg" : ""}>
                  <td>{fmtTime(r.createdAt)}{r.isTest && <span className="tag-test">dato de prueba</span>}</td>
                  <td>{r.event} · {r.market.slice(0, 60)}</td>
                  <td className="num">{r.sum.toFixed(4)}</td>
                  <td className="num">{r.stakeYes != null ? money(r.stakeYes) : "—"}</td>
                  <td className="num">{r.stakeNo != null ? money(r.stakeNo) : "—"}</td>
                  <td className="num">{r.tokens != null ? r.tokens.toFixed(2) : "—"}</td>
                  <td>{r.status}{r.signed && r.status === "dry-run" && <span className="muted"> (firmado local)</span>}</td>
                  <td className="muted">{r.reason.slice(0, 140)}</td>
                  <td className="muted">{[r.yesOrderId, r.noOrderId].filter(Boolean).map(x => String(x).slice(0, 10) + "…").join(" / ") || "—"}</td>
                  <td className="num">{r.latencyMs ?? "—"}</td>
                </tr>
              ))}
              {exec && exec.rows.length === 0 && <tr><td colSpan={10} className="muted">Sin intentos: ningún mercado ha bajado de {exec.config.threshold.toFixed(2)}.</td></tr>}
              {!exec && !execError && <tr><td colSpan={10} className="muted">Cargando…</td></tr>}
            </tbody>
          </table>
          <p className="muted note">
            Compra las dos patas (BUY SÍ y BUY NO, misma cantidad de tokens, FOK al mejor ask) publicadas juntas en un POST /orders. No es una transacción atómica:
            la CLOB procesa cada orden por separado, así que una pata puede entrar y la otra no. Ese caso queda como "parcial", con exposición abierta, y activa el kill switch.
          </p>
        </section>
      </main>
    </div>
  );
}
