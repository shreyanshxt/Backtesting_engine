import { useEffect, useMemo, useRef, useState } from "react";
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  Filler,
  Tooltip,
} from "chart.js";
import { Line, Bar } from "react-chartjs-2";
import {
  Activity,
  BarChart3,
  Code2,
  Download,
  LayoutDashboard,
  ListOrdered,
  Play,
  RefreshCw,
  X,
} from "lucide-react";

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, BarElement, Filler, Tooltip);

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

// Mirrors the CSS variables in index.css; Chart.js needs literal colors.
const T = {
  line: "#232327",
  text: "#ececef",
  dim: "#9a9aa3",
  faint: "#5c5c66",
  panel2: "#17171a",
  accent: "#d4f53c",
  up: "#3ddc97",
  down: "#ff5f5f",
  blue: "#6aa7ff",
  mono: "'IBM Plex Mono', monospace",
};

// ids must match strategy_map in backtest_api.py
const STRATEGIES = [
  { id: "momentum", label: "Momentum" },
  { id: "mean_reversion", label: "Mean Reversion" },
  { id: "rsi", label: "RSI" },
  { id: "mac", label: "MA Crossover" },
  { id: "rebalance", label: "Rebalance" },
  { id: "ml", label: "ML Model" },
  { id: "multi", label: "Multi-Regime" },
  { id: "custom", label: "Custom Code" },
];

const RISK_DEFAULTS = { leverage: 1.0, stopLoss: 5.0, takeProfit: 15.0, posSize: 10.0, commission: 0.05 };

const DEFAULT_CODE = `class CustomStrategy(Strategy):
    """
    Available Globals: pd, np, Strategy, MarketEvent, SignalEvent
    Class Inherits: Strategy
    """
    def __init__(self, bars, events, **kwargs):
        super().__init__(bars, events, **kwargs)
        # Initialize flags for each symbol
        self.bought = {s: False for s in self.symbol_list}

    def calculate_signals(self, event):
        if event.type == 'MARKET':
            for s in self.symbol_list:
                # self.bars.get_latest_bars(symbol, N=1) -> List of tuples
                bars = self.bars.get_latest_bars(s, N=1)

                if bars and not self.bought[s]:
                    # SignalEvent(1, symbol, time, type, strength)
                    self.events.put(SignalEvent(1, s, bars[0][0], 'LONG', 1.0))
                    self.bought[s] = True`;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ─── Formatting ──────────────────────────────────────────────────────────────
const usd = (n, d = 2) =>
  (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (n, d = 2) => (n > 0 ? "+" : "") + n.toFixed(d) + "%";
const tone = (n) => (n > 0 ? "up" : n < 0 ? "down" : "");
const statNum = (stats, key) => (typeof stats?.[key] === "number" ? stats[key] : null);

// ─── Turn the API response into what the views render ───────────────────────
function shapeResult(result) {
  const capital = result.metadata?.initial_capital || 1000000;
  // The engine emits its start-date row first even when the data begins earlier; keep dates ascending.
  const rows = (result.charts || []).filter((c, i, a) => !(i === 0 && a[1] && c.date > a[1].date));
  const dates = rows.map((c) => c.date);
  const equity = rows.map((c) => c.equity * capital);
  const benchmark = rows.map((c) => (c.benchmark ?? 1) * capital);
  const drawdown = rows.map((c) => c.drawdown * 100);
  const hasBenchmark = benchmark.some((v) => Math.abs(v - capital) > 1e-6);

  const trades = (result.recent_trades || []).map((t, i) => ({
    id: i + 1,
    sym: t.symbol,
    side: t.side,
    entry: t.entry_price || 0,
    exit: t.exit_price || 0,
    ret: t.pnl_pct || 0,
    pnl: t.pnl || 0,
    entryDate: t.entry_time || "",
    date: t.exit_time || t.entry_time || "",
    dur: t.duration || "",
  }));

  // Monthly returns from month-end equity.
  const monthEnd = new Map();
  rows.forEach((c, i) => monthEnd.set(c.date.slice(0, 7), equity[i]));
  const monthly = {};
  let prev = equity[0];
  for (const [ym, val] of monthEnd) {
    const [y, m] = ym.split("-").map(Number);
    (monthly[y] ||= Array(12).fill(null))[m - 1] = (val / prev - 1) * 100;
    prev = val;
  }

  return { capital, dates, equity, benchmark, drawdown, hasBenchmark, trades, monthly, stats: result.stats || {}, meta: result.metadata || {} };
}

function sliceRange(dates, range) {
  if (range === "ALL" || dates.length === 0) return 0;
  const last = new Date(dates[dates.length - 1]);
  const from = new Date(last);
  if (range === "YTD") from.setMonth(0, 1);
  else from.setMonth(from.getMonth() - { "1M": 1, "3M": 3, "6M": 6, "1Y": 12 }[range]);
  const iso = from.toISOString().slice(0, 10);
  const i = dates.findIndex((d) => d >= iso);
  return i < 0 ? 0 : i;
}

function downloadTradesCsv(trades, symbol) {
  const head = "id,symbol,side,entry_date,exit_date,entry_price,exit_price,return_pct,pnl,duration";
  const lines = trades.map((t) => [t.id, t.sym, t.side, t.entryDate, t.date, t.entry, t.exit, t.ret, t.pnl, t.dur].join(","));
  const url = URL.createObjectURL(new Blob([[head, ...lines].join("\n")], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `${symbol}_trades.csv` });
  a.click();
  URL.revokeObjectURL(url);
}

// ─── Charts ──────────────────────────────────────────────────────────────────
const axis = (cb) => ({
  ticks: { color: T.faint, font: { size: 10, family: T.mono }, maxTicksLimit: 7, ...(cb && { callback: cb }) },
  grid: { color: T.line },
  border: { display: false },
});
const tooltip = (label) => ({
  backgroundColor: T.panel2,
  borderColor: T.line,
  borderWidth: 1,
  titleColor: T.dim,
  bodyColor: T.text,
  titleFont: { family: T.mono },
  bodyFont: { family: T.mono },
  callbacks: { label },
});

function EquityChart({ r, range, setRange }) {
  const start = sliceRange(r.dates, range);
  const labels = r.dates.slice(start);
  const datasets = [
    {
      label: "Strategy",
      data: r.equity.slice(start),
      borderColor: T.accent,
      borderWidth: 1.75,
      fill: true,
      backgroundColor: (ctx) => {
        const { chartArea, ctx: c } = ctx.chart;
        if (!chartArea) return "transparent";
        const g = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
        g.addColorStop(0, "rgba(212,245,60,0.18)");
        g.addColorStop(1, "rgba(212,245,60,0)");
        return g;
      },
      pointRadius: 0,
      tension: 0.2,
    },
  ];
  if (r.hasBenchmark)
    datasets.push({ label: "Benchmark", data: r.benchmark.slice(start), borderColor: T.blue, borderWidth: 1.25, borderDash: [4, 4], pointRadius: 0, tension: 0.2 });

  const xCb = function (v) {
    return this.getLabelForValue(v);
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <div className="legend">
          <h2 style={{ color: T.text, marginRight: 8 }}>Equity curve</h2>
          <span><i style={{ background: T.accent }} />Strategy</span>
          {r.hasBenchmark && <span><i style={{ background: T.blue }} />Benchmark</span>}
        </div>
        <div className="seg" role="group" aria-label="Chart range">
          {["1M", "3M", "6M", "YTD", "1Y", "ALL"].map((k) => (
            <button key={k} aria-pressed={range === k} onClick={() => setRange(k)}>{k}</button>
          ))}
        </div>
      </div>
      <div className="chart" style={{ height: 280 }}>
        <Line
          data={{ labels, datasets }}
          options={{
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: { legend: { display: false }, tooltip: tooltip((c) => ` ${c.dataset.label}: ${usd(c.raw, 0)}`) },
            scales: { x: axis(xCb), y: axis((v) => "$" + (v / 1000).toFixed(0) + "k") },
          }}
        />
      </div>
    </section>
  );
}

function DrawdownChart({ r, range }) {
  const start = sliceRange(r.dates, range);
  const xCb = function (v) {
    return this.getLabelForValue(v);
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Drawdown</h2>
        <span className="hint mono">max {pct(Math.min(0, ...r.drawdown))}</span>
      </div>
      <div className="chart" style={{ height: 130 }}>
        <Line
          data={{
            labels: r.dates.slice(start),
            datasets: [{ data: r.drawdown.slice(start), borderColor: T.down, borderWidth: 1.25, backgroundColor: "rgba(255,95,95,0.12)", fill: true, pointRadius: 0, tension: 0.2 }],
          }}
          options={{
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: "index", intersect: false },
            plugins: { legend: { display: false }, tooltip: tooltip((c) => ` ${c.raw.toFixed(2)}%`) },
            scales: { x: axis(xCb), y: axis((v) => v.toFixed(0) + "%") },
          }}
        />
      </div>
    </section>
  );
}

function DistributionChart({ trades }) {
  const bins = useMemo(() => {
    if (!trades.length) return [];
    const step = 2;
    const lo = Math.floor(Math.min(...trades.map((t) => t.ret)) / step) * step;
    const hi = Math.ceil(Math.max(...trades.map((t) => t.ret)) / step) * step || step;
    const out = [];
    for (let x = lo; x < hi; x += step) out.push({ x, n: 0 });
    trades.forEach((t) => {
      const i = Math.min(out.length - 1, Math.floor((t.ret - lo) / step));
      out[i].n++;
    });
    return out;
  }, [trades]);

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Trade return distribution</h2>
        <span className="hint">2% buckets</span>
      </div>
      <div className="chart" style={{ height: 220 }}>
        {bins.length ? (
          <Bar
            data={{
              labels: bins.map((b) => `${b.x}%`),
              datasets: [{ data: bins.map((b) => b.n), backgroundColor: bins.map((b) => (b.x >= 0 ? T.up : T.down)), borderRadius: 2, barPercentage: 0.9, categoryPercentage: 0.9 }],
            }}
            options={{
              responsive: true,
              maintainAspectRatio: false,
              plugins: { legend: { display: false }, tooltip: tooltip((c) => ` ${c.raw} trades`) },
              scales: { x: { ...axis(), grid: { display: false } }, y: axis() },
            }}
          />
        ) : (
          <div className="chart-empty">No closed trades</div>
        )}
      </div>
    </section>
  );
}

function MonthlyHeatmap({ monthly }) {
  const years = Object.keys(monthly).sort();
  const cell = (v) => {
    if (v == null) return { background: "transparent", color: T.faint };
    const a = Math.min(Math.abs(v) / 10, 1) * 0.55 + 0.08;
    return { background: v >= 0 ? `rgba(61,220,151,${a})` : `rgba(255,95,95,${a})`, color: T.text };
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Monthly returns</h2>
        <span className="hint">From month-end equity</span>
      </div>
      <div className="table-wrap">
        <table className="heat">
          <thead>
            <tr>
              <th />
              {MONTHS.map((m) => <th key={m}>{m}</th>)}
              <th>Year</th>
            </tr>
          </thead>
          <tbody>
            {years.map((y) => {
              const row = monthly[y];
              const total = (row.reduce((p, v) => (v == null ? p : p * (1 + v / 100)), 1) - 1) * 100;
              return (
                <tr key={y}>
                  <td className="year">{y}</td>
                  {row.map((v, i) => (
                    <td key={i} style={cell(v)}>{v == null ? "" : v.toFixed(1).replace(/^-0\.0$/, "0.0")}</td>
                  ))}
                  <td className={tone(total)} style={{ fontWeight: 600 }}>{pct(total, 1)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ─── Panels ──────────────────────────────────────────────────────────────────
function Kpis({ r }) {
  const final = r.equity[r.equity.length - 1] ?? r.capital;
  const totalRet = (final / r.capital - 1) * 100;
  const s = r.stats;
  const items = [
    { label: "Total return", value: pct(totalRet), cls: tone(totalRet), sub: `${usd(final - r.capital, 0)} P&L` },
    { label: "CAGR", value: statNum(s, "CAGR (%)") != null ? pct(s["CAGR (%)"]) : "n/a", cls: tone(s["CAGR (%)"]), sub: "annualised" },
    { label: "Sharpe", value: statNum(s, "Sharpe Ratio")?.toFixed(2) ?? "n/a", sub: `Sortino ${statNum(s, "Sortino Ratio")?.toFixed(2) ?? "n/a"}` },
    { label: "Max drawdown", value: statNum(s, "Max Drawdown (%)") != null ? pct(s["Max Drawdown (%)"]) : "n/a", cls: "down", sub: "peak to trough" },
    { label: "Win rate", value: statNum(s, "Win Rate (%)") != null ? s["Win Rate (%)"].toFixed(1) + "%" : "n/a", sub: `${s["Total Trades"] ?? r.trades.length} trades` },
    { label: "Final equity", value: usd(final, 0), sub: `from ${usd(r.capital, 0)}` },
  ];
  return (
    <div className="kpis">
      {items.map((k) => (
        <div className="kpi" key={k.label}>
          <div className="kpi-label">{k.label}</div>
          <div className={`kpi-value ${k.cls || ""}`}>{k.value}</div>
          <div className="kpi-sub">{k.sub}</div>
        </div>
      ))}
    </div>
  );
}

function Slider({ label, k, min, max, step, unit, config, set }) {
  const v = config[k];
  return (
    <div className="slider">
      <div className="slider-top">
        <label htmlFor={`s-${k}`}>{label}</label>
        <b>{v}{unit}</b>
      </div>
      <input
        id={`s-${k}`}
        type="range"
        min={min}
        max={max}
        step={step}
        value={v}
        style={{ "--p": `${((v - min) / (max - min)) * 100}%` }}
        onChange={(e) => set({ [k]: parseFloat(e.target.value) })}
      />
    </div>
  );
}

function ConfigPanel({ config, set, onRun, running, openEditor }) {
  return (
    <section className="panel">
      <div className="panel-head"><h2>Strategy</h2></div>
      <div className="strats" role="group" aria-label="Strategy">
        {STRATEGIES.map((s) => (
          <button key={s.id} aria-pressed={config.strategy === s.id} onClick={() => set({ strategy: s.id })}>{s.label}</button>
        ))}
      </div>
      {config.strategy === "custom" && (
        <div className="note">
          Runs the <code className="mono">CustomStrategy</code> class from the editor.{" "}
          <button className="up" style={{ fontWeight: 600 }} onClick={openEditor}>Open editor</button>
        </div>
      )}
      <span className="label">Risk and execution</span>
      <Slider label="Leverage" k="leverage" min={1} max={5} step={0.1} unit="x" config={config} set={set} />
      <Slider label="Stop loss" k="stopLoss" min={1} max={20} step={0.5} unit="%" config={config} set={set} />
      <Slider label="Take profit" k="takeProfit" min={1} max={50} step={0.5} unit="%" config={config} set={set} />
      <Slider label="Position size" k="posSize" min={1} max={100} step={1} unit="%" config={config} set={set} />
      <Slider label="Commission" k="commission" min={0} max={0.5} step={0.01} unit="%" config={config} set={set} />
      <div className="row" style={{ marginTop: 4 }}>
        <button className="btn" style={{ flex: 1 }} onClick={() => set(RISK_DEFAULTS)}>Reset</button>
        <button className="btn primary" style={{ flex: 2 }} onClick={() => onRun()} disabled={running}>
          {running ? <RefreshCw size={14} className="spin" /> : <Play size={14} />} Apply and rerun
        </button>
      </div>
    </section>
  );
}

function TradeTable({ trades, limit, symbol, title = "Trades" }) {
  const [side, setSide] = useState("ALL");
  const [sort, setSort] = useState("date");
  const filtered = trades.filter((t) => side === "ALL" || t.side === side);
  const rows = [...filtered]
    .sort((a, b) => (sort === "pnl" ? b.pnl - a.pnl : sort === "ret" ? b.ret - a.ret : b.id - a.id))
    .slice(0, limit ?? filtered.length);

  return (
    <section className="panel">
      <div className="panel-head">
        <h2>{title}</h2>
        <div className="row" style={{ flex: "none", alignItems: "center" }}>
          <div className="seg" role="group" aria-label="Side filter">
            {["ALL", "LONG", "SHORT"].map((f) => (
              <button key={f} aria-pressed={side === f} onClick={() => setSide(f)}>{f}</button>
            ))}
          </div>
          <select className="select" value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort trades">
            <option value="date">Newest</option>
            <option value="pnl">Best P&amp;L</option>
            <option value="ret">Best return</option>
          </select>
          <button className="btn" style={{ height: 28 }} onClick={() => downloadTradesCsv(filtered, symbol)} disabled={!filtered.length} title="Download CSV">
            <Download size={13} /> CSV
          </button>
        </div>
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th className="num">#</th><th>Symbol</th><th>Side</th>
              <th className="num">Entry</th><th className="num">Exit</th>
              <th className="num">Return</th><th className="num">P&amp;L</th>
              <th>Closed</th><th className="num">Held</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id}>
                <td className="num dim">{t.id}</td>
                <td style={{ fontWeight: 600 }}>{t.sym}</td>
                <td><span className={`tag ${t.side === "SHORT" ? "short" : "long"}`}>{t.side}</span></td>
                <td className="num dim">{t.entry.toFixed(2)}</td>
                <td className="num dim">{t.exit.toFixed(2)}</td>
                <td className={`num ${tone(t.ret)}`}>{pct(t.ret)}</td>
                <td className={`num ${tone(t.pnl)}`}>{usd(t.pnl)}</td>
                <td className="mono dim">{t.date}</td>
                <td className="num dim">{t.dur}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <div className="chart-empty" style={{ height: 80, marginTop: 8 }}>No trades match</div>}
      </div>
      <div className="table-foot">Showing {rows.length} of {filtered.length} trades (the API returns the last 50)</div>
    </section>
  );
}

function MetricsPanel({ stats, all }) {
  const keys = all
    ? Object.keys(stats)
    : ["Sharpe Ratio", "Sortino Ratio", "Calmar Ratio", "Profit Factor", "Expectancy", "Avg Win", "Avg Loss", "Max Win Streak", "Max Loss Streak", "Avg Trade Duration (hrs)"].filter((k) => k in stats);
  const fmtVal = (k, v) => {
    if (typeof v !== "number") return String(v);
    if (/Avg Win|Avg Loss|Expectancy|Equity/.test(k)) return usd(v);
    if (/%/.test(k)) return v.toFixed(2) + "%";
    return Number.isInteger(v) ? v.toString() : v.toFixed(2);
  };
  const cls = (k, v) => (typeof v === "number" && /Avg Loss|Drawdown/.test(k) ? "down" : typeof v === "number" && /Avg Win|Expectancy/.test(k) ? tone(v) : "");
  return (
    <section className="panel">
      <div className="panel-head"><h2>{all ? "All statistics" : "Risk metrics"}</h2></div>
      <div className="metrics">
        {keys.map((k) => (
          <div className="metric" key={k}>
            <span>{k.replace(/ \((%|hrs)\)/, "")}</span>
            <b className={cls(k, stats[k])}>{fmtVal(k, stats[k])}</b>
          </div>
        ))}
      </div>
    </section>
  );
}

function Editor({ config, set, onRun, running }) {
  const gutter = useRef(null);
  const lines = config.customCode.split("\n").length;
  const onKeyDown = (e) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const el = e.target;
    const { selectionStart: a, selectionEnd: b } = el;
    set({ customCode: config.customCode.slice(0, a) + "    " + config.customCode.slice(b) });
    requestAnimationFrame(() => (el.selectionStart = el.selectionEnd = a + 4));
  };
  return (
    <div className="editor">
      <div className="editor-pane">
        <div className="page-head">
          <div>
            <h1>Strategy editor</h1>
            <p>Define a <code className="mono">CustomStrategy</code> class. It runs against {config.symbol} with the current risk settings.</p>
          </div>
          <button className="btn primary" onClick={() => onRun({ strategy: "custom" })} disabled={running}>
            {running ? <RefreshCw size={14} className="spin" /> : <Play size={14} />} Save and run
          </button>
        </div>
        <div className="code">
          <div className="gutter" ref={gutter} aria-hidden="true">
            {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
          </div>
          <textarea
            value={config.customCode}
            onChange={(e) => set({ customCode: e.target.value })}
            onKeyDown={onKeyDown}
            onScroll={(e) => (gutter.current.scrollTop = e.target.scrollTop)}
            spellCheck={false}
            aria-label="Strategy code"
          />
        </div>
      </div>
      <aside className="ref">
        <div>
          <span className="label">Globals</span>
          {[
            ["pd, np", "pandas and numpy."],
            ["Strategy", "Base class your strategy inherits from."],
            ["MarketEvent", "Emitted for every new price bar."],
            ["SignalEvent", "Put one on the queue to trade."],
          ].map(([n, d]) => (
            <div className="ref-item" key={n}><code>{n}</code><p>{d}</p></div>
          ))}
        </div>
        <div>
          <span className="label">Methods</span>
          {[
            ["self.bars.get_latest_bars(sym, N)", "The N most recent bars for a symbol."],
            ["self.events.put(signal)", "Queue a SignalEvent."],
            ["SignalEvent(1, sym, time, side, strength)", "side is 'LONG', 'SHORT' or 'EXIT'."],
          ].map(([n, d]) => (
            <div className="ref-item" key={n}><code>{n}</code><p>{d}</p></div>
          ))}
        </div>
      </aside>
    </div>
  );
}

function Empty({ onRun, running, apiUp }) {
  return (
    <div className="empty">
      <Activity size={22} />
      <h3>No backtest yet</h3>
      <p>
        Pick a ticker, date range and strategy, then run it. Results come from the engine at{" "}
        <span className="mono">{API_URL}</span>.
      </p>
      {apiUp === false && <p className="down">The API is not reachable. Start it with <span className="mono">python3 backtest_api.py</span>.</p>}
      <button className="btn primary" onClick={() => onRun()} disabled={running} style={{ marginTop: 6 }}>
        <Play size={14} /> Run backtest
      </button>
    </div>
  );
}

// ─── App ─────────────────────────────────────────────────────────────────────
const NAV = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "analytics", label: "Analytics", icon: BarChart3 },
  { id: "trades", label: "Trades", icon: ListOrdered },
  { id: "editor", label: "Strategy editor", icon: Code2 },
];

export default function App() {
  const [view, setView] = useState("overview");
  const [config, setConfig] = useState({
    symbol: "NVDA",
    strategy: "momentum",
    startDate: "2023-01-01",
    endDate: "2024-12-31",
    ...RISK_DEFAULTS,
    customCode: DEFAULT_CODE,
  });
  const [result, setResult] = useState(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState(null);
  const [range, setRange] = useState("ALL");
  const [apiUp, setApiUp] = useState(null);
  const set = (patch) => setConfig((c) => ({ ...c, ...patch }));

  useEffect(() => {
    fetch(API_URL + "/").then((r) => setApiUp(r.ok), () => setApiUp(false));
  }, []);

  async function runBacktest(overrides = {}) {
    const cfg = { ...config, ...overrides };
    if (overrides.strategy) set(overrides);
    setRunning(true);
    setError(null);
    try {
      const body = new FormData();
      ["symbol", "strategy", "startDate", "endDate", "leverage", "stopLoss", "takeProfit", "posSize", "commission", "customCode"].forEach((k) =>
        body.append(k, cfg[k])
      );
      const res = await fetch(API_URL + "/backtest", { method: "POST", body });
      const json = await res.json();
      if (json.error) {
        setError({ message: json.error, traceback: json.traceback });
        return;
      }
      if (!res.ok || !json.charts) throw new Error(`Unexpected response (HTTP ${res.status})`);
      setApiUp(true);
      setResult({ ...shapeResult(json), symbol: cfg.symbol, strategy: cfg.strategy });
      if (view === "editor") setView("overview");
    } catch (err) {
      setApiUp(false);
      setError({ message: `Could not reach the backtest API at ${API_URL}. ${err.message}` });
    } finally {
      setRunning(false);
    }
  }

  const r = result;
  const stratLabel = r && STRATEGIES.find((s) => s.id === r.strategy)?.label;

  return (
    <div className="shell">
      <aside className="rail">
        <div className="brand">
          <div className="brand-mark"><Activity size={16} strokeWidth={2.5} /></div>
          <div>
            <div className="brand-name">NexusQuant</div>
            <div className="brand-sub">BACKTESTING</div>
          </div>
        </div>
        <nav className="nav">
          {NAV.map((n) => (
            <button key={n.id} aria-current={view === n.id ? "page" : undefined} onClick={() => setView(n.id)}>
              <n.icon size={16} /> {n.label}
            </button>
          ))}
        </nav>
        <div className="rail-foot">
          <span className={`dot ${apiUp ? "ok" : apiUp === false ? "bad" : ""}`} />
          {apiUp ? "Engine online" : apiUp === false ? "Engine offline" : "Checking engine"}
        </div>
      </aside>

      <div className="main">
        <header className="runbar">
          <label className="field">
            <span>Ticker</span>
            <input className="input ticker" value={config.symbol} onChange={(e) => set({ symbol: e.target.value.toUpperCase().trim() })} />
          </label>
          <label className="field">
            <span>From</span>
            <input className="input" type="date" value={config.startDate} onChange={(e) => set({ startDate: e.target.value })} />
          </label>
          <label className="field">
            <span>To</span>
            <input className="input" type="date" value={config.endDate} onChange={(e) => set({ endDate: e.target.value })} />
          </label>
          <label className="field">
            <span>Strategy</span>
            <select className="input" value={config.strategy} onChange={(e) => set({ strategy: e.target.value })}>
              {STRATEGIES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </label>
          <div className="spacer" />
          <button className="btn primary" onClick={() => runBacktest()} disabled={running || !config.symbol}>
            {running ? <RefreshCw size={14} className="spin" /> : <Play size={14} />}
            {running ? "Running" : "Run backtest"}
          </button>
        </header>
        <div className="progress" style={{ visibility: running ? "visible" : "hidden" }} />

        {view === "editor" ? (
          <>
            {error && <div style={{ padding: "16px 24px 0" }}><ErrorBox error={error} onClose={() => setError(null)} /></div>}
            <Editor config={config} set={set} onRun={runBacktest} running={running} />
          </>
        ) : (
          <main className="content">
            <div className="page-head">
              <h1>{NAV.find((n) => n.id === view).label}</h1>
              {r && (
                <p className="mono">
                  {r.symbol} · {stratLabel} · {r.dates[0]} to {r.dates[r.dates.length - 1]} · {r.meta.fills ?? 0} fills
                </p>
              )}
            </div>
            {error && <ErrorBox error={error} onClose={() => setError(null)} />}

            {view === "overview" && (
              <>
                {r && <Kpis r={r} />}
                <div className="grid-main">
                  <div className="stack">
                    {r ? (
                      <>
                        <EquityChart r={r} range={range} setRange={setRange} />
                        <DrawdownChart r={r} range={range} />
                      </>
                    ) : (
                      <Empty onRun={runBacktest} running={running} apiUp={apiUp} />
                    )}
                  </div>
                  <ConfigPanel config={config} set={set} onRun={runBacktest} running={running} openEditor={() => setView("editor")} />
                </div>
                {r && (
                  <div className="grid-2">
                    <TradeTable trades={r.trades} limit={8} symbol={r.symbol} title="Recent trades" />
                    <MetricsPanel stats={r.stats} />
                  </div>
                )}
              </>
            )}

            {view === "analytics" &&
              (r ? (
                <>
                  <Kpis r={r} />
                  <MonthlyHeatmap monthly={r.monthly} />
                  <div className="grid-2">
                    <DistributionChart trades={r.trades} />
                    <MetricsPanel stats={r.stats} all />
                  </div>
                </>
              ) : (
                <Empty onRun={runBacktest} running={running} apiUp={apiUp} />
              ))}

            {view === "trades" &&
              (r ? <TradeTable trades={r.trades} symbol={r.symbol} title="Closed trades" /> : <Empty onRun={runBacktest} running={running} apiUp={apiUp} />)}
          </main>
        )}
      </div>
    </div>
  );
}

function ErrorBox({ error, onClose }) {
  return (
    <div className="alert" role="alert">
      <div className="grow">
        <b className="down">Backtest failed.</b> {error.message}
        {error.traceback && <pre>{error.traceback}</pre>}
      </div>
      <button onClick={onClose} aria-label="Dismiss"><X size={16} /></button>
    </div>
  );
}
