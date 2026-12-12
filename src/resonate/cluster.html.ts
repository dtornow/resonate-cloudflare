export const CLUSTER_UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Resonate · Cloudflare Durable Objects</title>
<style>
  :root {
    --cf-orange: #f6821f;
    --cf-orange-hover: #e5710e;
    --cf-orange-soft: #fff4ea;
    --cf-blue: #0051c3;
    --cf-blue-soft: #eff5ff;
    --bg: #f6f7f9;
    --surface: #ffffff;
    --surface-2: #fafbfc;
    --border: #e2e5ea;
    --border-strong: #cdd3dc;
    --ink: #1d2433;
    --ink-2: #4a5568;
    --muted: #6b7688;
    --ok: #15803d;
    --ok-bg: #ecfdf3;
    --ok-bd: #bbf7d0;
    --pend: #b45309;
    --pend-bg: #fffbeb;
    --pend-bd: #fde68a;
    --err: #be123c;
    --err-bg: #fff1f2;
    --err-bd: #fecdd3;
    --wf: #f6821f;
    --rpc: #0051c3;
    --run: #6d28d9;
    --sleep: #d97706;
    --promise: #0f766e;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font-family: var(--sans); font-size: 13px; -webkit-font-smoothing: antialiased; }
  button, input, select, textarea { font-family: inherit; font-size: 13px; color: var(--ink); }
  a { color: var(--cf-blue); text-decoration: none; }
  a:hover { text-decoration: underline; }

  .shell { display: grid; grid-template-columns: 228px 1fr; height: 100vh; }
  .nav {
    background: var(--surface); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0;
  }
  .brand {
    height: 54px; padding: 0 16px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; gap: 10px;
  }
  .brand-mark {
    width: 28px; height: 28px; border-radius: 7px; background: var(--cf-orange);
    display: grid; place-items: center; color: #fff; font-weight: 800; font-size: 14px;
    box-shadow: 0 1px 2px rgba(246,130,31,.35);
  }
  .brand-title { font-weight: 700; font-size: 14px; line-height: 1.15; }
  .brand-sub { font-size: 11px; color: var(--muted); }
  .nav-group { padding: 12px 10px; display: flex; flex-direction: column; gap: 2px; }
  .nav-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); padding: 4px 10px 6px; }
  .nav-item {
    display: flex; align-items: center; gap: 9px; padding: 8px 10px; border-radius: 6px;
    cursor: pointer; color: var(--ink-2); font-weight: 500; border: none; background: none; text-align: left;
    position: relative; width: 100%;
  }
  .nav-item:hover { background: var(--bg); color: var(--ink); }
  .nav-item.active { background: var(--cf-orange-soft); color: #b85300; font-weight: 600; }
  .nav-item.active::before {
    content: ""; position: absolute; left: -10px; top: 5px; bottom: 5px; width: 3px;
    background: var(--cf-orange); border-radius: 0 3px 3px 0;
  }
  .nav-foot {
    margin-top: auto; padding: 12px 14px; border-top: 1px solid var(--border);
    font-size: 11px; color: var(--muted); display: flex; flex-direction: column; gap: 5px;
  }
  .nav-foot-row { display: flex; align-items: center; justify-content: space-between; }
  .status-dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; margin-right: 5px; }
  .status-dot.ok { background: #16a34a; }
  .status-dot.pend { background: var(--cf-orange); }
  .status-dot.err { background: #e11d48; }

  .content { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .topbar {
    height: 54px; background: var(--surface); border-bottom: 1px solid var(--border);
    padding: 0 24px; display: flex; align-items: center; gap: 12px; flex: none;
  }
  .crumbs { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); min-width: 0; }
  .crumbs .crumb-link { color: var(--cf-blue); cursor: pointer; font-weight: 500; }
  .crumbs .crumb-cur { color: var(--ink); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .top-actions { margin-left: auto; display: flex; align-items: center; gap: 8px; }

  .btn {
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 6px;
    padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
    display: inline-flex; align-items: center; gap: 6px; transition: background .12s, border-color .12s;
  }
  .btn:hover { background: var(--bg); border-color: #aeb7c4; }
  .btn.primary { background: var(--cf-orange); border-color: var(--cf-orange); color: #fff; }
  .btn.primary:hover { background: var(--cf-orange-hover); border-color: var(--cf-orange-hover); }
  .btn.ok { background: var(--ok-bg); border-color: var(--ok-bd); color: var(--ok); }
  .btn.err { background: var(--err-bg); border-color: var(--err-bd); color: var(--err); }
  .btn.sm { padding: 3px 8px; font-size: 11px; }

  .page { flex: 1; overflow-y: auto; padding: 22px 26px; display: flex; flex-direction: column; gap: 18px; }
  .page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  .page-title { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; margin: 0; }
  .page-sub { font-size: 13px; color: var(--muted); margin-top: 3px; }

  .kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 14px; }
  .card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
    box-shadow: 0 1px 2px rgba(16,24,40,.03);
  }
  .kpi { padding: 14px 16px; }
  .kpi-label { font-size: 12px; color: var(--muted); font-weight: 500; }
  .kpi-val { font-size: 24px; font-weight: 700; margin-top: 6px; font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: 11px; color: var(--muted); margin-top: 4px; }

  .card-head {
    padding: 12px 16px; border-bottom: 1px solid var(--border);
    display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  }
  .card-title { font-size: 14px; font-weight: 600; }
  .toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .input, .select {
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 6px;
    padding: 6px 10px; font-size: 12px; outline: none;
  }
  .input:focus, .select:focus { border-color: var(--cf-blue); box-shadow: 0 0 0 2px rgba(0,81,195,.12); }
  .seg { display: inline-flex; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 2px; }
  .seg button {
    border: none; background: none; padding: 4px 10px; border-radius: 4px;
    font-size: 12px; font-weight: 500; color: var(--ink-2); cursor: pointer;
  }
  .seg button.active { background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,.06); }

  table { width: 100%; border-collapse: collapse; }
  th {
    text-align: left; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em;
    color: var(--muted); padding: 9px 14px; background: var(--surface-2); border-bottom: 1px solid var(--border);
  }
  td { padding: 10px 14px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  tbody tr { cursor: pointer; transition: background .1s; }
  tbody tr:hover { background: #f9fafc; }
  tbody tr:last-child td { border-bottom: none; }
  .mono { font-family: var(--mono); font-size: 12px; }
  .pill {
    display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600;
    padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg);
  }
  .pill.resolved { color: var(--ok); background: var(--ok-bg); border-color: var(--ok-bd); }
  .pill.pending { color: var(--pend); background: var(--pend-bg); border-color: var(--pend-bd); }
  .pill.rejected, .pill.rejected_canceled, .pill.rejected_timedout { color: var(--err); background: var(--err-bg); border-color: var(--err-bd); }

  .detail-grid { display: grid; grid-template-columns: 1fr 350px; gap: 16px; align-items: start; }
  .wf-head {
    display: grid; grid-template-columns: minmax(280px, 44%) 1fr;
    background: var(--surface-2); border-bottom: 1px solid var(--border); font-size: 11px; color: var(--muted); font-weight: 600;
  }
  .wf-head > div { padding: 8px 12px; }
  .ticks { display: flex; justify-content: space-between; font-family: var(--mono); font-weight: 500; }
  .wf-row {
    display: grid; grid-template-columns: minmax(280px, 44%) 1fr;
    border-bottom: 1px solid var(--border); cursor: pointer; align-items: center;
  }
  .wf-row:last-child { border-bottom: none; }
  .wf-row:hover { background: #f9fafc; }
  .wf-row.selected { background: var(--cf-orange-soft); }
  .wf-label {
    display: flex; align-items: center; gap: 6px; padding: 8px 10px;
    border-right: 1px solid var(--border); min-width: 0;
  }
  .kind {
    font-family: var(--mono); font-size: 10px; font-weight: 700; padding: 1px 6px;
    border-radius: 4px; text-transform: uppercase; flex: none;
  }
  .kind.workflow { background: var(--cf-orange-soft); color: #b85300; }
  .kind.rpc { background: var(--cf-blue-soft); color: var(--cf-blue); }
  .kind.run { background: #f3e8ff; color: var(--run); }
  .kind.sleep { background: var(--pend-bg); color: var(--pend); }
  .kind.promise { background: #ccfbf1; color: var(--promise); }
  .op { font-weight: 600; white-space: nowrap; }
  .sid { font-family: var(--mono); font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .link-pill {
    font-family: var(--mono); font-size: 10px; font-weight: 600; padding: 2px 7px; border-radius: 999px;
    border: 1px solid #bfdbfe; background: var(--cf-blue-soft); color: var(--cf-blue); cursor: pointer; flex: none;
  }
  .link-pill:hover { background: #dbeafe; }
  .track { position: relative; height: 30px; margin: 0 12px; }
  .gridline { position: absolute; top: 0; bottom: 0; width: 1px; background: #eef0f4; pointer-events: none; }
  .bar {
    position: absolute; top: 7px; height: 16px; border-radius: 4px; min-width: 5px;
    display: flex; align-items: center; padding: 0 6px; font-family: var(--mono); font-size: 10px; font-weight: 600;
    color: #fff; white-space: nowrap;
  }
  .bar.workflow { background: var(--wf); }
  .bar.rpc { background: var(--rpc); }
  .bar.run { background: var(--run); }
  .bar.sleep { background: var(--sleep); }
  .bar.promise { background: var(--promise); }
  .bar.pending { background-image: repeating-linear-gradient(-45deg, rgba(255,255,255,.25) 0 6px, transparent 6px 12px); }
  .bar.rejected, .bar.rejected_canceled, .bar.rejected_timedout { background: var(--err); }
  .dur-outside { position: absolute; top: 8px; font-family: var(--mono); font-size: 10px; color: var(--ink-2); white-space: nowrap; }

  .inspector-body { padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
  .kv { display: grid; grid-template-columns: 86px 1fr; gap: 6px 8px; font-size: 12px; }
  .kv .k { color: var(--muted); }
  .kv .v { font-family: var(--mono); word-break: break-all; }
  .block-title { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin-bottom: 5px; }
  pre {
    margin: 0; padding: 9px 10px; background: var(--bg); border: 1px solid var(--border);
    border-radius: 6px; font-family: var(--mono); font-size: 11px; overflow-x: auto; color: var(--ink);
  }
  .settle-box {
    padding: 12px; border-radius: 8px; background: #f0fdfa; border: 1px solid #99f6e4;
    display: flex; flex-direction: column; gap: 8px;
  }
  .modal-bg {
    position: fixed; inset: 0; background: rgba(15,23,42,.42); display: none;
    place-items: center; z-index: 50; padding: 16px;
  }
  .modal-bg.open { display: grid; }
  .modal { width: 100%; max-width: 480px; background: var(--surface); border-radius: 10px; border: 1px solid var(--border); box-shadow: 0 20px 45px rgba(15,23,42,.22); overflow: hidden; }
  .modal-body { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 12px; font-weight: 600; color: var(--ink-2); }
  .err-msg { font-size: 12px; color: var(--err); background: var(--err-bg); border: 1px solid var(--err-bd); border-radius: 6px; padding: 7px 10px; }
  .pager { display: flex; align-items: center; justify-content: space-between; padding: 10px 16px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); }
  .empty { padding: 36px 20px; text-align: center; color: var(--muted); }
  @media (max-width: 1100px) {
    .kpis { grid-template-columns: repeat(2, 1fr); }
    .detail-grid { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<div class="shell">
  <aside class="nav">
    <div class="brand">
      <div class="brand-mark">R</div>
      <div>
        <div class="brand-title">Resonate</div>
        <div class="brand-sub">Cloudflare Durable Objects</div>
      </div>
    </div>
    <div class="nav-group">
      <div class="nav-label">Cluster</div>
      <button class="nav-item active" data-view="overview">Overview</button>
      <button class="nav-item" data-view="runs">Workflows</button>
      <button class="nav-item" data-view="functions">Functions</button>
    </div>
    <div class="nav-foot">
      <div class="nav-foot-row"><span><span class="status-dot pend" id="idxDot"></span>D1 Index</span><span class="mono" id="idxBadge">—</span></div>
      <div class="nav-foot-row"><span><span class="status-dot ok"></span>Packages</span><span class="mono" id="groupsBadge">—</span></div>
    </div>
  </aside>

  <div class="content">
    <header class="topbar">
      <div class="crumbs" id="crumbs"></div>
      <div class="top-actions">
        <button class="btn" id="refreshBtn">Refresh</button>
        <button class="btn primary" id="invokeOpenBtn">+ Invoke Workflow</button>
      </div>
    </header>
    <main class="page" id="page"></main>
  </div>
</div>

<div class="modal-bg" id="invokeModal">
  <div class="modal">
    <div class="card-head">
      <span class="card-title">Invoke Workflow</span>
      <button class="btn sm" id="invokeCloseBtn">Close</button>
    </div>
    <div class="modal-body">
      <div class="field">
        <label>Package</label>
        <select class="select mono" id="invBinding"></select>
      </div>
      <div class="field">
        <label>Function Name</label>
        <select class="select mono" id="invFunc"></select>
      </div>
      <div class="field">
        <label>Promise ID</label>
        <input class="input mono" id="invId" placeholder="e.g. order-123" />
      </div>
      <div class="field">
        <label>Arguments (JSON array)</label>
        <textarea class="input mono" id="invArgs" rows="3">[]</textarea>
      </div>
      <div class="err-msg" id="invErr" style="display:none"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button class="btn" id="invokeCancelBtn">Cancel</button>
        <button class="btn primary" id="invokeSubmitBtn">Invoke</button>
      </div>
    </div>
  </div>
</div>

<script>
const app = {
  view: "overview",
  runId: null,
  runBinding: null,
  bindings: [],
  catalog: {},
  selectedSpanId: null,
  settleDrafts: {},
  filters: { q: "", state: "", binding: "", func: "", roots: false, offset: 0 },
  poll: null,
  searchTimer: null,
  renderSeq: 0,
};

async function fetchJson(url, init) {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error || "Request failed (" + res.status + ")");
  return body;
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtDur(ms) {
  if (ms == null || ms < 0) return "—";
  if (ms === 0) return "0ms";
  if (ms < 1) return "<1ms";
  if (ms < 1000) return Math.round(ms) + "ms";
  return (ms / 1000).toFixed(2) + "s";
}
function fmtTime(ts) {
  if (!ts) return "—";
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function originOf(id) {
  const i = id.indexOf(":");
  return i === -1 ? id : id.slice(0, i);
}
function pill(st) {
  const dot = st === "resolved" ? "ok" : st === "pending" ? "pend" : "err";
  return '<span class="pill ' + esc(st) + '"><span class="status-dot ' + dot + '" style="margin:0"></span>' + esc(st) + "</span>";
}

function setView(view, runId = null, runBinding = null) {
  clearTimeout(app.poll);
  clearTimeout(app.searchTimer);
  app.view = view;
  app.runId = runId;
  app.runBinding = runBinding;
  app.selectedSpanId = null;
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === (view === "detail" ? "runs" : view)));
  render();
}

function updateBindings(list, catalog, indexed) {
  if (Array.isArray(list) && list.length) {
    app.bindings = list;
    document.getElementById("groupsBadge").textContent = list.join(", ");
  }
  if (catalog && typeof catalog === "object") {
    app.catalog = catalog;
  }
  if (typeof indexed === "boolean") {
    const dot = document.getElementById("idxDot");
    dot.className = "status-dot " + (indexed ? "ok" : "err");
    document.getElementById("idxBadge").textContent = indexed ? "enabled" : "off";
  }
}

function renderCrumbs() {
  const el = document.getElementById("crumbs");
  if (app.view === "overview") {
    el.innerHTML = '<span>Resonate</span><span>/</span><span class="crumb-cur">Overview</span>';
  } else if (app.view === "runs") {
    el.innerHTML = '<span class="crumb-link" id="cHome">Resonate</span><span>/</span><span class="crumb-cur">Workflows</span>';
    document.getElementById("cHome").onclick = () => setView("overview");
  } else if (app.view === "functions") {
    el.innerHTML = '<span class="crumb-link" id="cHome">Resonate</span><span>/</span><span class="crumb-cur">Functions</span>';
    document.getElementById("cHome").onclick = () => setView("overview");
  } else {
    el.innerHTML = '<span class="crumb-link" id="cHome">Resonate</span><span>/</span><span class="crumb-link" id="cRuns">Workflows</span><span>/</span><span class="crumb-cur mono">' + esc(app.runId) + "</span>";
    document.getElementById("cHome").onclick = () => setView("overview");
    document.getElementById("cRuns").onclick = () => setView("runs");
  }
}

async function render() {
  const seq = ++app.renderSeq;
  renderCrumbs();
  try {
    if (app.view === "overview") await renderOverview(seq);
    else if (app.view === "runs") await renderRuns(seq);
    else if (app.view === "functions") await renderFunctions(seq);
    else await renderDetail(seq);
  } catch (e) {
    if (seq !== app.renderSeq) return;
    document.getElementById("page").innerHTML = '<div class="card"><div class="empty" style="color:var(--err)">' + esc(e.message || String(e)) + "</div></div>";
  }
}

async function renderOverview(seq = ++app.renderSeq) {
  const page = document.getElementById("page");
  const data = await fetchJson("/api/overview");
  if (seq !== app.renderSeq) return;
  updateBindings(data.bindings, data.catalog, data.indexed);
  const c = data.counts || { total: 0, roots: 0, halted: 0, pending: 0, resolved: 0, failed: 0, avg_ms: null };
  const rate = c.total ? Math.round(((c.resolved || 0) / c.total) * 100) + "%" : "—";
  const halted = data.halted || [];
  const failed = data.failed || [];
  const pending = data.pending || [];
  page.innerHTML = \`
    <div class="page-head">
      <div>
        <h1 class="page-title">Cluster Overview</h1>
        <div class="page-sub">Halted, failed, and pending workflows needing attention across all packages</div>
      </div>
    </div>
    <div class="kpis">
      <div class="card kpi" style="cursor:pointer" id="kpiAll"><div class="kpi-label">Total Workflows</div><div class="kpi-val">\${c.total || 0}</div><div class="kpi-sub">\${c.roots || 0} top-level roots</div></div>
      <div class="card kpi" style="cursor:pointer" id="kpiHalt"><div class="kpi-label">Halted</div><div class="kpi-val" style="color:var(--err)">\${c.halted || 0}</div><div class="kpi-sub">Stopped · needs continue</div></div>
      <div class="card kpi" style="cursor:pointer" id="kpiFail"><div class="kpi-label">Failed / Timed Out</div><div class="kpi-val" style="color:var(--err)">\${c.failed || 0}</div><div class="kpi-sub">Rejected or expired</div></div>
      <div class="card kpi" style="cursor:pointer" id="kpiPend"><div class="kpi-label">Pending / Waiting</div><div class="kpi-val" style="color:var(--pend)">\${c.pending || 0}</div><div class="kpi-sub">Active or awaiting input</div></div>
      <div class="card kpi" style="cursor:pointer" id="kpiOk"><div class="kpi-label">Resolved</div><div class="kpi-val" style="color:var(--ok)">\${c.resolved || 0}</div><div class="kpi-sub">\${rate} · avg \${esc(fmtDur(c.avg_ms))}</div></div>
    </div>
    <div class="card">
      <div class="card-head">
        <div style="display:flex;align-items:center;gap:8px">
          <span class="card-title">Halted</span>
          <span class="pill rejected">\${c.halted || 0}</span>
        </div>
        <button class="btn sm" id="viewAllHalted">View all →</button>
      </div>
      \${halted.length ? renderHaltedTable(halted) : '<div class="empty" style="color:var(--ok)">All clear — no halted workflows.</div>'}
    </div>
    <div class="card">
      <div class="card-head">
        <div style="display:flex;align-items:center;gap:8px">
          <span class="card-title">Failed &amp; Timed Out</span>
          <span class="pill rejected">\${c.failed || 0}</span>
        </div>
        <button class="btn sm" id="viewAllFailed">View all →</button>
      </div>
      \${failed.length ? renderRunsTable(failed) : '<div class="empty" style="color:var(--ok)">All clear — no failed or timed out workflows.</div>'}
    </div>
    <div class="card">
      <div class="card-head">
        <div style="display:flex;align-items:center;gap:8px">
          <span class="card-title">Pending / Waiting</span>
          <span class="pill pending">\${c.pending || 0}</span>
          <span style="font-size:12px;color:var(--muted)">Oldest first</span>
        </div>
        <button class="btn sm" id="viewAllPending">View all →</button>
      </div>
      \${pending.length ? renderRunsTable(pending, true) : '<div class="empty">Nothing currently pending or waiting for input.</div>'}
    </div>
  \`;
  const goState = (st) => { app.filters = { q: "", state: st, binding: "", func: "", roots: false, offset: 0 }; setView("runs"); };
  document.getElementById("kpiAll").onclick = () => goState("");
  document.getElementById("kpiHalt").onclick = () => goState("halted");
  document.getElementById("kpiPend").onclick = () => goState("pending");
  document.getElementById("kpiOk").onclick = () => goState("resolved");
  document.getElementById("kpiFail").onclick = () => goState("failed");
  document.getElementById("viewAllHalted").onclick = () => goState("halted");
  document.getElementById("viewAllFailed").onclick = () => goState("failed");
  document.getElementById("viewAllPending").onclick = () => goState("pending");
  bindTableClicks(page);
  page.querySelectorAll("[data-continue-run]").forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      try {
        await fetchJson("/api/runs/" + encodeURIComponent(btn.dataset.continueRun) + "/continue", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ binding: btn.dataset.continueBinding || undefined }),
        });
        setTimeout(() => render(), 150);
      } catch (err) {
        btn.disabled = false;
        alert(err.message || String(err));
      }
    };
  });
}

function renderHaltedTable(rows) {
  return \`
    <table>
      <thead><tr><th>Workflow ID</th><th>Package</th><th>Function</th><th>Last Error</th><th>Created</th><th></th></tr></thead>
      <tbody>
        \${rows.map((r) => \`
          <tr data-open-run="\${esc(r.id)}" data-open-binding="\${esc(r.binding || "")}">
            <td class="mono" style="color:var(--cf-blue);font-weight:600">\${esc(r.id)}</td>
            <td><span class="kind rpc">\${esc(r.binding || "RESONATE")}</span></td>
            <td class="mono">\${esc(r.func || "(promise)")}</td>
            <td class="mono" style="color:var(--err);max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">\${esc(r.last_error || "Halted")}</td>
            <td class="mono" style="color:var(--muted)">\${esc(fmtTime(r.created_at))}</td>
            <td style="text-align:right"><button class="btn sm primary" data-continue-run="\${esc(r.id)}" data-continue-binding="\${esc(r.binding || "")}">Continue</button></td>
          </tr>
        \`).join("")}
      </tbody>
    </table>
  \`;
}

function renderRunsTable(rows, showWait = false) {
  if (!rows.length) return '<div class="empty">No matching workflows in D1 index.</div>';
  const now = Date.now();
  return \`
    <table>
      <thead><tr><th>Workflow ID</th><th>Package</th><th>Function</th><th>State</th><th>\${showWait ? "Waiting" : "Duration"}</th><th>Created</th><th>Parent</th></tr></thead>
      <tbody>
        \${rows.map((r) => \`
          <tr data-open-run="\${esc(r.id)}" data-open-binding="\${esc(r.binding || "")}">
            <td class="mono" style="color:var(--cf-blue);font-weight:600">\${esc(r.id)}</td>
            <td><span class="kind rpc">\${esc(r.binding || "RESONATE")}</span></td>
            <td class="mono">\${esc(r.func || "(promise)")}</td>
            <td>\${r.task_state === "halted" ? '<span class="pill rejected"><span class="status-dot err" style="margin:0"></span>halted</span>' : pill(r.state)}</td>
            <td class="mono">\${esc(r.settled_at != null ? fmtDur(r.settled_at - r.created_at) : (showWait ? fmtDur(Math.max(0, now - r.created_at)) : "running"))}</td>
            <td class="mono" style="color:var(--muted)">\${esc(fmtTime(r.created_at))}</td>
            <td class="mono" style="color:var(--muted)">\${esc(r.parent_id ? originOf(r.parent_id) : "root")}</td>
          </tr>
        \`).join("")}
      </tbody>
    </table>
  \`;
}

function renderFunctionsTable(rows) {
  if (!rows.length) return '<div class="empty">No functions registered yet.</div>';
  return \`
    <table style="table-layout:fixed">
      <colgroup><col style="width:28%" /><col style="width:9%" /><col style="width:9%" /><col style="width:9%" /><col style="width:9%" /><col style="width:13%" /><col style="width:13%" /><col style="width:10%" /></colgroup>
      <thead><tr><th>Function</th><th>Total</th><th>Pending</th><th>Resolved</th><th>Failed</th><th>Avg Duration</th><th>Last Run</th><th></th></tr></thead>
      <tbody>
        \${rows.map((f) => \`
          <tr data-filter-func="\${esc(f.func)}" data-filter-binding="\${esc(f.binding || "")}">
            <td class="mono" style="font-weight:600">\${esc(f.func)}</td>
            <td class="mono">\${f.total}</td>
            <td class="mono" style="color:var(--pend)">\${f.pending}</td>
            <td class="mono" style="color:var(--ok)">\${f.resolved}</td>
            <td class="mono" style="color:var(--err)">\${f.failed}</td>
            <td class="mono">\${esc(fmtDur(f.avg_ms))}</td>
            <td class="mono" style="color:var(--muted)">\${esc(fmtTime(f.last_run_at))}</td>
            <td style="text-align:right"><button class="btn sm" data-invoke-fn="\${esc(f.func)}" data-invoke-binding="\${esc(f.binding || "")}">Invoke</button></td>
          </tr>
        \`).join("")}
      </tbody>
    </table>
  \`;
}

function bindTableClicks(root) {
  root.querySelectorAll("[data-open-run]").forEach((tr) => {
    tr.onclick = () => setView("detail", tr.dataset.openRun, tr.dataset.openBinding || null);
  });
  root.querySelectorAll("[data-invoke-fn]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      openInvokeModal(btn.dataset.invokeFn, btn.dataset.invokeBinding || null);
    };
  });
  root.querySelectorAll("[data-filter-func]").forEach((tr) => {
    tr.onclick = () => {
      app.filters = {
        q: "",
        state: "",
        binding: tr.dataset.filterBinding || "",
        func: tr.dataset.filterFunc === "(promise)" ? "" : tr.dataset.filterFunc,
        roots: false,
        offset: 0,
      };
      setView("runs");
    };
  });
}

async function renderRuns(seq = ++app.renderSeq) {
  const page = document.getElementById("page");
  const prevFocus = document.activeElement?.id === "fQ" ? { start: document.activeElement.selectionStart, end: document.activeElement.selectionEnd } : null;
  const limit = 50;
  const qs = new URLSearchParams();
  if (app.filters.state) qs.set("state", app.filters.state);
  if (app.filters.binding) qs.set("binding", app.filters.binding);
  if (app.filters.func) qs.set("func", app.filters.func);
  if (app.filters.q) qs.set("q", app.filters.q);
  if (app.filters.roots) qs.set("roots", "1");
  if (app.filters.offset) qs.set("offset", String(app.filters.offset));
  const data = await fetchJson("/api/runs?" + qs.toString());
  if (seq !== app.renderSeq) return;
  updateBindings(data.bindings, data.catalog, data.indexed);
  const scopedFuncs = app.filters.binding
    ? [...new Set([...(app.catalog[app.filters.binding] || []), ...(app.filters.func ? [app.filters.func] : [])])].sort()
    : (data.funcs || []);
  const hasFilters = !!(app.filters.q || app.filters.state || app.filters.binding || app.filters.func || app.filters.roots);
  const total = data.total || 0;
  const runs = data.runs || [];
  const startIdx = total ? app.filters.offset + 1 : 0;
  const endIdx = app.filters.offset + runs.length;
  page.innerHTML = \`
    <div class="page-head">
      <div>
        <h1 class="page-title">Workflows</h1>
        <div class="page-sub">\${total} matching Durable Objects from D1 index</div>
      </div>
    </div>
    <div class="card">
      <div class="card-head">
        <div class="toolbar">
          <input class="input mono" id="fQ" style="width:220px" placeholder="Search ID or function..." value="\${esc(app.filters.q)}" />
          <div class="seg" id="fSt">
            <button class="\${app.filters.state === "" ? "active" : ""}" data-st="">All</button>
            <button class="\${app.filters.state === "halted" ? "active" : ""}" data-st="halted">Halted</button>
            <button class="\${app.filters.state === "pending" ? "active" : ""}" data-st="pending">Pending</button>
            <button class="\${app.filters.state === "resolved" ? "active" : ""}" data-st="resolved">Resolved</button>
            <button class="\${app.filters.state === "failed" ? "active" : ""}" data-st="failed">Failed</button>
          </div>
          <select class="select mono" id="fBind">
            <option value="">All packages</option>
            \${app.bindings.map((b) => '<option value="' + esc(b) + '"' + (b === app.filters.binding ? " selected" : "") + ">" + esc(b) + "</option>").join("")}
          </select>
          <select class="select mono" id="fFn">
            <option value="">All functions</option>
            \${scopedFuncs.map((f) => '<option value="' + esc(f) + '"' + (f === app.filters.func ? " selected" : "") + ">" + esc(f) + "</option>").join("")}
          </select>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:var(--ink-2);cursor:pointer">
            <input type="checkbox" id="fRoots" \${app.filters.roots ? "checked" : ""} /> Roots only
          </label>
          \${hasFilters ? '<button class="btn sm" id="fReset">Reset</button>' : ""}
        </div>
      </div>
      \${renderRunsTable(runs)}
      \${total > limit ? \`
        <div class="pager">
          <span>Showing \${startIdx}–\${endIdx} of \${total}</span>
          <div style="display:flex;gap:8px">
            <button class="btn sm" id="pgPrev" \${app.filters.offset <= 0 ? "disabled" : ""}>← Prev</button>
            <button class="btn sm" id="pgNext" \${endIdx >= total ? "disabled" : ""}>Next →</button>
          </div>
        </div>
      \` : ""}
    </div>
  \`;
  const fQ = document.getElementById("fQ");
  if (prevFocus) {
    fQ.focus();
    if (prevFocus.start != null) fQ.setSelectionRange(prevFocus.start, prevFocus.end);
  }
  fQ.oninput = (e) => {
    clearTimeout(app.searchTimer);
    const val = e.target.value.trim();
    app.searchTimer = setTimeout(() => {
      if (app.filters.q !== val) { app.filters.q = val; app.filters.offset = 0; render(); }
    }, 220);
  };
  fQ.onkeydown = (e) => {
    if (e.key === "Enter") { clearTimeout(app.searchTimer); app.filters.q = e.target.value.trim(); app.filters.offset = 0; render(); }
  };
  document.querySelectorAll("#fSt button").forEach((b) => {
    b.onclick = () => { app.filters.state = b.dataset.st; app.filters.offset = 0; render(); };
  });
  document.getElementById("fBind").onchange = (e) => {
    app.filters.binding = e.target.value;
    const allowed = app.filters.binding ? (app.catalog[app.filters.binding] || []) : null;
    if (allowed && app.filters.func && !allowed.includes(app.filters.func)) app.filters.func = "";
    app.filters.offset = 0;
    render();
  };
  document.getElementById("fFn").onchange = (e) => { app.filters.func = e.target.value; app.filters.offset = 0; render(); };
  document.getElementById("fRoots").onchange = (e) => { app.filters.roots = e.target.checked; app.filters.offset = 0; render(); };
  const resetBtn = document.getElementById("fReset");
  if (resetBtn) resetBtn.onclick = () => { app.filters = { q: "", state: "", binding: "", func: "", roots: false, offset: 0 }; render(); };
  const pgPrev = document.getElementById("pgPrev");
  if (pgPrev) pgPrev.onclick = () => { app.filters.offset = Math.max(0, app.filters.offset - limit); render(); };
  const pgNext = document.getElementById("pgNext");
  if (pgNext) pgNext.onclick = () => { app.filters.offset += limit; render(); };
  bindTableClicks(page);
}

async function renderFunctions(seq = ++app.renderSeq) {
  const page = document.getElementById("page");
  const data = await fetchJson("/api/functions");
  if (seq !== app.renderSeq) return;
  updateBindings(data.bindings, data.catalog, data.indexed);
  const byPkg = new Map();
  for (const b of app.bindings) byPkg.set(b, []);
  for (const f of data.functions || []) {
    const pkg = f.binding || "RESONATE";
    if (!byPkg.has(pkg)) byPkg.set(pkg, []);
    byPkg.get(pkg).push(f);
  }
  const pkgCards = [...byPkg.entries()].map(([pkg, rows]) => {
    const sorted = rows.slice().sort((a, b) => a.func.localeCompare(b.func));
    return \`
      <div class="card">
        <div class="card-head">
          <div style="display:flex;align-items:center;gap:8px">
            <span class="card-title">\${esc(pkg)}</span>
            <span class="kind rpc">do://\${esc(pkg)}</span>
            <span class="mono" style="font-size:12px;color:var(--muted)">\${sorted.length} function\${sorted.length === 1 ? "" : "s"}</span>
          </div>
        </div>
        \${renderFunctionsTable(sorted)}
      </div>
    \`;
  }).join("");
  page.innerHTML = \`
    <div class="page-head">
      <div>
        <h1 class="page-title">Functions</h1>
        <div class="page-sub">Packages and registered functions discovered via __resonate_v1_meta, merged with live D1 stats</div>
      </div>
    </div>
    \${pkgCards || '<div class="card"><div class="empty">No packages configured.</div></div>'}
  \`;
  bindTableClicks(page);
}

function buildSpanTree(spans) {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const children = new Map();
  const roots = [];
  for (const s of spans) {
    if (s.parentSpanId && byId.has(s.parentSpanId)) {
      if (!children.has(s.parentSpanId)) children.set(s.parentSpanId, []);
      children.get(s.parentSpanId).push(s);
    } else {
      roots.push(s);
    }
  }
  const out = [];
  const seen = new Set();
  function walk(n, d) {
    if (seen.has(n.spanId)) return;
    seen.add(n.spanId);
    out.push({ span: n, depth: d });
    for (const k of (children.get(n.spanId) || []).sort((a, b) => a.startTime - b.startTime || a.spanId.localeCompare(b.spanId))) {
      walk(k, d + 1);
    }
  }
  for (const r of roots.sort((a, b) => a.startTime - b.startTime)) walk(r, 0);
  for (const s of spans) if (!seen.has(s.spanId)) walk(s, 0);
  return out;
}

async function renderDetail(seq = ++app.renderSeq) {
  const page = document.getElementById("page");
  const q = app.runBinding ? "?binding=" + encodeURIComponent(app.runBinding) : "";
  const res = await fetch("/api/runs/" + encodeURIComponent(app.runId) + q);
  if (seq !== app.renderSeq) return;
  if (!res.ok) {
    page.innerHTML = '<div class="card"><div class="empty">Durable Object not found for <span class="mono">' + esc(app.runId) + "</span>.</div></div>";
    return;
  }
  const { binding, promise, trace, task } = await res.json();
  if (seq !== app.renderSeq) return;
  app.runBinding = binding;
  const spans = trace.spans || [];
  if (!app.selectedSpanId || !spans.some((s) => s.spanId === app.selectedSpanId)) {
    app.selectedSpanId = spans[0]?.spanId ?? null;
  }
  const prevSettleEl = document.getElementById("settleVal");
  const prevSettleFocus = document.activeElement === prevSettleEl ? { start: prevSettleEl.selectionStart, end: prevSettleEl.selectionEnd } : null;
  if (prevSettleEl && app.selectedSpanId) app.settleDrafts[app.selectedSpanId] = prevSettleEl.value;
  const now = Date.now();
  const rootSpan = spans.find((s) => s.spanId === promise.id) || spans[0];
  const minT = spans.length ? Math.min(...spans.map((s) => s.startTime)) : promise.createdAt;
  const maxT = spans.length ? Math.max(...spans.map((s) => s.finishTime ?? now), minT + 1) : Math.max(promise.settledAt ?? now, minT + 1);
  const total = Math.max(1, maxT - minT);
  const parentOrigin = rootSpan?.parentSpanId ? originOf(rootSpan.parentSpanId) : null;
  const rows = buildSpanTree(spans);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((p) => fmtDur(total * p));
  const selSpan = spans.find((s) => s.spanId === app.selectedSpanId);

  page.innerHTML = \`
    <div class="card" style="padding:16px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap">
      \${parentOrigin ? '<button class="btn sm" id="goParent">← Parent DO</button>' : ""}
      <div style="flex:1">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span class="kind rpc">\${esc(binding || "RESONATE")}</span>
          <span class="mono" style="font-size:16px;font-weight:700">\${esc(promise.id)}</span>
          \${pill(promise.state)}
          \${task ? '<span class="kind ' + (task.state === "halted" ? "promise" : "run") + '">task: ' + esc(task.state) + (task.retries ? " (retries " + task.retries + "/" + task.retryLimit + ")" : "") + "</span>" : ""}
        </div>
        <div style="font-size:12px;color:var(--muted);margin-top:4px">
          Live Durable Object state · Function <b class="mono" style="color:var(--ink)">\${esc(promise.param?.func || "(promise)")}</b> · Duration <b class="mono" style="color:var(--ink)">\${esc(fmtDur((promise.settledAt ?? now) - promise.createdAt))}</b> · \${spans.length} spans
        </div>
        \${task?.lastError ? '<div class="mono" style="font-size:12px;color:var(--err);margin-top:6px">Last error: ' + esc(task.lastError) + "</div>" : ""}
      </div>
      \${promise.state === "pending" && task && task.state !== "halted" ? '<button class="btn sm" id="haltBtn" style="color:var(--err);border-color:#f3c5c9">Halt</button>' : ""}
      \${task && task.state === "halted" ? '<button class="btn sm primary" id="continueBtn">Continue</button>' : ""}
    </div>

    <div class="detail-grid">
      <div class="card">
        <div class="card-head">
          <span class="card-title">Execution Timeline</span>
          <span style="font-size:11px;color:var(--muted)">\${spans.some((s) => s.state === "pending") ? "● Polling live DO" : "Settled"}</span>
        </div>
        <div class="wf-head">
          <div>Operation &amp; Spans</div>
          <div class="ticks">\${ticks.map((t) => "<span>" + esc(t) + "</span>").join("")}</div>
        </div>
        \${rows.map(({ span: s, depth }) => {
          const end = s.finishTime ?? now;
          const left = Math.min(99.4, Math.max(0, ((s.startTime - minT) / total) * 100));
          const width = Math.min(100 - left, Math.max(0.6, ((end - s.startTime) / total) * 100));
          const dur = fmtDur(end - s.startTime);
          const putInside = width > 14;
          const durStyle = left + width > 86 ? "right:" + (100 - left + 1.2) + "%" : "left:" + (left + width + 0.8) + "%";
          const shortId = s.spanId.length > 26 ? s.spanId.slice(0, 12) + "…" + s.spanId.slice(-10) : s.spanId;
          return \`
            <div class="wf-row \${s.spanId === app.selectedSpanId ? "selected" : ""}" data-span="\${esc(s.spanId)}">
              <div class="wf-label" style="padding-left:\${10 + depth * 16}px">
                <span class="kind \${esc(s.kind)}">\${esc(s.kind)}</span>
                <span class="op">\${esc(s.operation)}</span>
                \${s.peerSpanId ? '<button class="link-pill" data-open-do="' + esc(s.peerSpanId) + '" data-open-binding="' + esc(s.peerBinding || "") + '">Open ' + esc(s.peerBinding || "DO") + " →</button>" : ""}
                <span class="sid">\${esc(shortId)}</span>
              </div>
              <div class="track">
                <div class="gridline" style="left:25%"></div>
                <div class="gridline" style="left:50%"></div>
                <div class="gridline" style="left:75%"></div>
                <div class="bar \${esc(s.kind)} \${esc(s.state)}" style="left:\${left}%;width:\${width}%">\${putInside ? esc(dur) : ""}</div>
                \${putInside ? "" : '<div class="dur-outside" style="' + durStyle + '">' + esc(dur) + "</div>"}
              </div>
            </div>
          \`;
        }).join("")}
      </div>

      <div class="card">
        <div class="card-head">
          <span class="card-title">Span Inspector</span>
          \${selSpan ? '<span class="kind ' + esc(selSpan.kind) + '">' + esc(selSpan.kind) + "</span>" : ""}
        </div>
        <div class="inspector-body" id="inspectorBody">
          \${selSpan ? renderSpanInspector(selSpan) : '<div class="empty">Select a span.</div>'}
        </div>
      </div>
    </div>
  \`;

  if (parentOrigin) document.getElementById("goParent").onclick = () => setView("detail", parentOrigin);
  const haltBtn = document.getElementById("haltBtn");
  if (haltBtn) {
    haltBtn.onclick = async () => {
      haltBtn.disabled = true;
      try {
        await fetchJson("/api/runs/" + encodeURIComponent(promise.id) + "/halt", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ binding, reason: "Halted by operator" }),
        });
        render();
      } catch (err) {
        haltBtn.disabled = false;
        alert(err.message || String(err));
      }
    };
  }
  const continueBtn = document.getElementById("continueBtn");
  if (continueBtn) {
    continueBtn.onclick = async () => {
      continueBtn.disabled = true;
      try {
        await fetchJson("/api/runs/" + encodeURIComponent(promise.id) + "/continue", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ binding }),
        });
        setTimeout(() => render(), 150);
      } catch (err) {
        continueBtn.disabled = false;
        alert(err.message || String(err));
      }
    };
  }
  page.querySelectorAll("[data-open-do]").forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); setView("detail", b.dataset.openDo, b.dataset.openBinding || null); };
  });
  page.querySelectorAll("[data-span]").forEach((row) => {
    row.onclick = () => {
      app.selectedSpanId = row.dataset.span;
      render();
    };
  });
  bindSpanActions(selSpan, prevSettleFocus);

  clearTimeout(app.poll);
  if (spans.some((s) => s.state === "pending")) {
    app.poll = setTimeout(() => { if (app.view === "detail" && seq === app.renderSeq) render(); }, 350);
  }
}

function renderSpanInspector(s) {
  const dur = s.finishTime != null ? fmtDur(s.finishTime - s.startTime) : "running";
  const settleable = s.state === "pending" && s.kind !== "rpc";
  const draft = app.settleDrafts[s.spanId] ?? '"yes"';
  return \`
    <div class="kv">
      <div class="k">Operation</div><div class="v">\${esc(s.operation)}</div>
      <div class="k">State</div><div class="v">\${pill(s.state)}</div>
      <div class="k">Duration</div><div class="v">\${esc(dur)}</div>
      \${s.attempts ? '<div class="k">Failed Attempts</div><div class="v">' + esc(s.attempts) + "</div>" : ""}
      \${s.lastError ? '<div class="k">Last Error</div><div class="v" style="color:var(--err)">' + esc(s.lastError) + "</div>" : ""}
      <div class="k">Span ID</div><div class="v">\${esc(s.spanId)}</div>
      <div class="k">Trace ID</div><div class="v">\${esc(s.traceId)}</div>
      \${s.parentSpanId ? '<div class="k">Parent</div><div class="v">' + esc(s.parentSpanId) + "</div>" : ""}
      \${s.peerSpanId ? '<div class="k">Target DO</div><div class="v"><button class="link-pill" id="openPeerDo">' + esc(s.peerSpanId) + " →</button></div>" : ""}
    </div>
    \${settleable ? \`
      <div class="settle-box">
        <div class="block-title" style="margin:0;color:var(--promise)">Settle Pending Promise</div>
        <input class="input mono" id="settleVal" value="\${esc(draft)}" />
        <div style="display:flex;gap:8px">
          <button class="btn ok" id="doResolve" style="flex:1;justify-content:center">Resolve</button>
          <button class="btn err" id="doReject" style="flex:1;justify-content:center">Reject</button>
        </div>
      </div>
    \` : ""}
    \${s.param !== undefined ? '<div><div class="block-title">Input (param)</div><pre>' + esc(JSON.stringify(s.param, null, 2)) + "</pre></div>" : ""}
    \${s.value !== undefined ? '<div><div class="block-title">Output (value)</div><pre>' + esc(JSON.stringify(s.value, null, 2)) + "</pre></div>" : ""}
    <div><div class="block-title">Tags</div><pre>\${esc(JSON.stringify(s.tags, null, 2))}</pre></div>
  \`;
}

function bindSpanActions(s, prevSettleFocus) {
  if (!s) return;
  const openBtn = document.getElementById("openPeerDo");
  if (openBtn) openBtn.onclick = () => setView("detail", s.peerSpanId, s.peerBinding || null);
  const settleInput = document.getElementById("settleVal");
  if (settleInput) {
    settleInput.oninput = () => { app.settleDrafts[s.spanId] = settleInput.value; };
    if (prevSettleFocus) {
      settleInput.focus();
      if (prevSettleFocus.start != null) settleInput.setSelectionRange(prevSettleFocus.start, prevSettleFocus.end);
    }
  }
  const rBtn = document.getElementById("doResolve");
  const jBtn = document.getElementById("doReject");
  if (rBtn && jBtn) {
    const go = async (st) => {
      let val = settleInput ? settleInput.value : "";
      try { val = JSON.parse(val); } catch {}
      rBtn.disabled = true;
      jBtn.disabled = true;
      try {
        await fetchJson("/api/runs/" + encodeURIComponent(s.spanId) + "/settle", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ state: st, value: val, binding: app.runBinding || undefined }),
        });
        delete app.settleDrafts[s.spanId];
        render();
      } catch (err) {
        rBtn.disabled = false;
        jBtn.disabled = false;
        alert(err.message || String(err));
      }
    };
    rBtn.onclick = () => go("resolved");
    jBtn.onclick = () => go("rejected");
  }
}

function populateInvokeFuncs(binding, selectedFn) {
  const fnSel = document.getElementById("invFunc");
  const fns = (app.catalog[binding] || []).slice();
  if (selectedFn && !fns.includes(selectedFn)) fns.unshift(selectedFn);
  fnSel.innerHTML = fns.map((f) => '<option value="' + esc(f) + '"' + (f === selectedFn ? " selected" : "") + ">" + esc(f) + "</option>").join("");
}

function setInvokeError(msg) {
  const el = document.getElementById("invErr");
  el.textContent = msg || "";
  el.style.display = msg ? "block" : "none";
}

function openInvokeModal(fnHint = null, bindingHint = null) {
  const ts = Date.now().toString(36).slice(-4);
  const sel = document.getElementById("invBinding");
  const list = app.bindings.length ? app.bindings : ["RESONATE"];
  const chosen = bindingHint && list.includes(bindingHint) ? bindingHint : list[0];
  sel.innerHTML = list.map((b) => '<option value="' + esc(b) + '"' + (b === chosen ? " selected" : "") + ">" + esc(b) + "</option>").join("");
  const fnName = fnHint || (app.catalog[chosen] || [])[0] || "";
  populateInvokeFuncs(chosen, fnName);
  sel.onchange = () => {
    const fns = app.catalog[sel.value] || [];
    populateInvokeFuncs(sel.value, fns[0] || "");
  };
  document.getElementById("invId").value = (fnName || "wf") + "-" + ts;
  document.getElementById("invArgs").value = "[]";
  setInvokeError("");
  document.getElementById("invokeModal").classList.add("open");
}

function closeInvokeModal() {
  setInvokeError("");
  document.getElementById("invokeModal").classList.remove("open");
}

document.querySelectorAll(".nav-item").forEach((b) => { b.onclick = () => setView(b.dataset.view); });
document.getElementById("refreshBtn").onclick = () => render();
document.getElementById("invokeOpenBtn").onclick = () => openInvokeModal();
document.getElementById("invokeCloseBtn").onclick = closeInvokeModal;
document.getElementById("invokeCancelBtn").onclick = closeInvokeModal;
document.getElementById("invokeModal").onclick = (e) => { if (e.target.id === "invokeModal") closeInvokeModal(); };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.getElementById("invokeModal").classList.contains("open")) closeInvokeModal();
});
document.getElementById("invokeSubmitBtn").onclick = async () => {
  const binding = document.getElementById("invBinding").value;
  const id = document.getElementById("invId").value.trim();
  const func = document.getElementById("invFunc").value.trim();
  if (!id) { setInvokeError("Promise ID is required."); return; }
  if (!func) { setInvokeError("Function name is required."); return; }
  let args;
  try {
    args = JSON.parse(document.getElementById("invArgs").value);
  } catch {
    setInvokeError("Arguments must be valid JSON (a JSON array, e.g. [1, 2]).");
    return;
  }
  if (!Array.isArray(args)) {
    setInvokeError('Arguments must be a JSON array, e.g. ["order-1"].');
    return;
  }
  setInvokeError("");
  const submitBtn = document.getElementById("invokeSubmitBtn");
  submitBtn.disabled = true;
  try {
    await fetchJson("/api/runs/" + encodeURIComponent(id) + "/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ param: { func, args }, tags: { "resonate:target": "do://" + binding } }),
    });
    closeInvokeModal();
    setView("detail", id, binding);
  } catch (err) {
    setInvokeError(err.message || String(err));
  } finally {
    submitBtn.disabled = false;
  }
};

render();
</script>
</body>
</html>`;
