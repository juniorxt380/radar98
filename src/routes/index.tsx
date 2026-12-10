import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Market, Settings } from "../lib/types";
import { loadSettings, saveSettings } from "../lib/storage";
import { scan } from "../lib/scanner";
import { simulate } from "../lib/simulator";
import { sendTelegram, formatAlert } from "../lib/telegram";
import { maybeExecute, getLogs } from "../lib/executor";
import { SettingsPanel } from "../components/SettingsPanel";

export const Route = createFileRoute("/")({ component: App });

type SortKey = "margin" | "event";

function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [markets, setMarkets] = useState<Market[] >([]);
  const [selected, setSelected] = useState<Market | null>(null);
  const [stake, setStake] = useState(100);
  const [category, setCategory] = useState("Todas");
  const [sortKey, setSortKey] = useState<SortKey >("margin");
  const [banner, setBanner] = useState<string | null>(null);
  const [lastAlert, setLastAlert] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [logs, setLogs] = useState(getLogs());

  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const data = await scan();
        if (!alive) return;
        setMarkets(data);
        const hit = data.find(m => m.sum < settings.threshold);
        if (hit && Date.now() - lastAlert > 60000) {
          setBanner(`Oportunidad: ${hit.event} — suma ${(hit.sum * 100).toFixed(2)}¢, margen ${hit.margin.toFixed(2)}%`);
          setLastAlert(Date.now());
          audioRef.current?.play().catch(() => {});
          if (settings.telegramEnabled && settings.telegramToken && settings.telegramChatId) {
            sendTelegram(settings.telegramToken, settings.telegramChatId, formatAlert(hit)).catch(() => {});
          }
          maybeExecute(hit, settings).then(() => setLogs(getLogs()));
        }
      } catch {}
    };
    tick();
    const id = setInterval(tick, 30000);
    return () => { alive = false; clearInterval(id); };
  }, [settings.threshold, settings.telegramEnabled, settings.telegramToken, settings.telegramChatId, lastAlert]);

  const categories = useMemo(() => ["Todas", ...Array.from(new Set(markets.map(m => m.category)))], [markets]);
  const filtered = useMemo(() => {
    let rows = markets.filter(m => category === "Todas" || m.category === category);
    rows = rows.filter(m => m.sum <= settings.threshold);
    rows.sort((a, b) => sortKey === "margin" ? b.margin - a.margin : a.event.localeCompare(b.event));
    return rows;
  }, [markets, category, settings.threshold, sortKey]);

  const sim = selected ? simulate({ stake, yesAsk: selected.yesAsk, noAsk: selected.noAsk }) : null;

  async function testTelegram() {
    if (!settings.telegramToken || !settings.telegramChatId) return;
    await sendTelegram(settings.telegramToken, settings.telegramChatId, "🟢 Radar 98 conectado. Prueba OK.");
  }

  return (
    <div className="app">
      <header>
        <h1>RADAR 98</h1>
        <nav className="nav">
          <Link to="/" activeOptions={{ exact: true }}>Radar</Link>
          <Link to="/historial">Historial</Link>
        </nav>
        <span className="badge">Polymarket mint/merge · cada 30s</span>
      </header>
      <main>
        {banner && <div className="banner">{banner}</div>}
        <div className="controls">
          <select value={category} onChange={e => setCategory(e.target.value)}>{categories.map(c => <option key={c} value={c as string} >{c}</option>)}</select>
          <label className="muted">Umbral <input type="number" step="0.01" style={{width:70}} value={settings.threshold} onChange={e => { const t = { ...settings, threshold: +e.target.value }; setSettings(t); saveSettings(t); }} /></label>
          <button onClick={() => setSortKey(sortKey === "margin" ? "event" : "margin")}>Ordenar: {sortKey === "margin" ? "margen" : "evento"}</button>
          <button className="primary" onClick={() => { const a = new Audio(); a.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAACJWAAACABAAZGF0YQAAAAA="; audioRef.current = a; a.play(); setBanner("Alerta de prueba"); setTimeout(() => setBanner(null), 2000); }}>Probar alerta</button>
        </div>
        <table>
          <thead>
            <tr><th>Evento</th><th>Mercado</th><th>Categoría</th><th>SÍ</th><th>NO</th><th>Suma</th><th>Margen</th></tr>
          </thead>
          <tbody>
            {filtered.map(m => (
              <tr key={m.id} className={m.sum < 0.98 ? "green" : ""} onClick={() => setSelected(m)} style={{cursor:"pointer"}}>
                <td>{m.event}</td>
                <td>{m.question.slice(0, 60)}</td>
                <td>{m.category}</td>
                <td>{(m.yesAsk*100).toFixed(1)}¢</td>
                <td>{(m.noAsk*100).toFixed(1)}¢</td>
                <td>{(m.sum*100).toFixed(2)}¢</td>
                <td>{m.margin.toFixed(2)}%</td>
              </tr>
            ))}
            {filtered.length === 0 && <tr><td colSpan={7} className="muted">Sin huecos bajo el umbral. Baja el umbral a 1.00 para ver el libro completo.</td></tr>}
          </tbody>
        </table>
        <h2 style={{marginTop:16, fontSize:14, color:"#8fb8c4"}}>Registro de ejecución</h2>
        <table>
          <thead><tr><th>Hora</th><th>Evento</th><th>Acción</th><th>Detalle</th></tr></thead>
          <tbody>
            {logs.map((l, i) => (
              <tr key={i}><td>{new Date(l.at).toLocaleTimeString()}</td><td>{l.event}</td><td>{l.action}</td><td>{l.detail.slice(0, 90)}</td></tr>
            ))}
            {logs.length === 0 && <tr><td colSpan={4} className="muted">Sin eventos aún.</td></tr>}
          </tbody>
        </table>
      </main>
      <aside>
        <h2>Simulación</h2>
        {selected ? (
          <>
            <p className="muted">{selected.event}</p>
            <p className="muted">{selected.question}</p>
            <label className="muted">Cantidad invertida</label>
            <input type="number" value={stake} onChange={e => setStake(+e.target.value)} />
            {sim && (
              <div>
                <div className="sim-row"><span>Tokens SÍ</span><span>{sim.yesTokens.toFixed(2)}</span></div>
                <div className="sim-row"><span>Tokens NO</span><span>{sim.noTokens.toFixed(2)}</span></div>
                <div className="sim-row"><span>Costo compra</span><span>${sim.buyCost.toFixed(2)}</span></div>
                <div className="sim-row"><span>Costo mint</span><span>${sim.mintCost.toFixed(2)}</span></div>
                <div className="sim-row"><span>Retorno merge</span><span className="pos">${sim.mergeReturn.toFixed(2)}</span></div>
                <div className="sim-row"><span>Comisión</span><span>-${sim.fee.toFixed(2)}</span></div>
                <div className="sim-row"><span>Ganancia neta</span><span className={sim.net > 0 ? "pos" : "muted"}>${sim.net.toFixed(2)}</span></div>
              </div>
            )}
          </>
        ) : <p className="muted">Selecciona un mercado en la tabla.</p>}
      </aside>
      <SettingsPanel settings={settings} onChange={setSettings} onTest={testTelegram} />
      <audio ref={audioRef} className="alert-sound" />
    </div>
  );
}
