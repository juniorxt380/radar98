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
      </main>
    </div>
  );
}
