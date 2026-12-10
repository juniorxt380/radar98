import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

export const Route = createFileRoute("/historial")({ component: Historial });

type Row = { id: number; marketId: string; event: string; market: string; sum: number; margin: number; minSum: number; openedAt: number; closedAt: number | null; open: boolean; durationSeconds: number };
type Summary = { totalGaps: number; openGaps: number; avgDurationSeconds: number; maxDurationSeconds: number; topMarket: { marketId: string; market: string; event: string; count: number } | null };
type History = { summary: Summary; rows: Row[]; generatedAt: number };

function fmtDur(s: number) { return Math.round(s).toLocaleString("es-CO"); }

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
    const id = setInterval(load, 30000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  // Segundos en vivo para huecos abiertos entre recargas.
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const drift = data ? Math.max(0, Math.floor((now - tickAt) / 1000)) : 0;

  const rows = useMemo(() => {
    const list = (data?.rows ?? []).map(r => ({ ...r, live: r.open ? r.durationSeconds + drift : r.durationSeconds }));
    if (sorted) list.sort((a, b) => dir === "asc" ? a.live - b.live : b.live - a.live);
    return list;
  }, [data, drift, sorted, dir]);

  const s = data?.summary;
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
        <div className="stats">
          <div className="stat"><span className="muted">Huecos detectados</span><b>{s ? s.totalGaps : "—"}</b>{s && s.openGaps > 0 && <small className="muted">{s.openGaps} abiertos</small>}</div>
          <div className="stat"><span className="muted">Duración promedio</span><b>{s ? `${fmtDur(s.avgDurationSeconds)} s` : "—"}</b></div>
          <div className="stat"><span className="muted">Duración máxima</span><b>{s ? `${fmtDur(s.maxDurationSeconds)} s` : "—"}</b></div>
          <div className="stat wide"><span className="muted">Mercado con más huecos</span><b title={s?.topMarket?.market}>{s?.topMarket ? s.topMarket.market : "—"}</b>{s?.topMarket && <small className="muted">{s.topMarket.event} · {s.topMarket.count} veces</small>}</div>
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
                <td>{new Date(r.openedAt).toLocaleString("es-CO")}</td>
              </tr>
            ))}
            {data && rows.length === 0 && <tr><td colSpan={5} className="muted">Aún no se ha detectado ningún hueco. El servidor revisa los mercados cada 30 segundos.</td></tr>}
            {!data && !error && <tr><td colSpan={5} className="muted">Cargando…</td></tr>}
          </tbody>
        </table>
        <p className="muted" style={{ marginTop: 10 }}>Los huecos abiertos (en verde) muestran el tiempo transcurrido hasta ahora; el promedio y el máximo los incluyen.</p>
      </main>
    </div>
  );
}
