const HISTORY = 48;
const KPI_KEYS = ["rpm", "speed", "coolant_temp", "battery", "throttle"];
const LINE_KEYS = ["rpm", "speed", "engine_load"];
const BAR_KEYS = ["engine_load", "throttle", "coolant_temp", "battery", "maf", "intake_temp", "map", "fuel_level"];

const VALUE_RANGES = {
  rpm: [0, 12000],
  speed: [0, 350],
  engine_load: [0, 100],
  coolant_temp: [-40, 150],
  throttle: [0, 100],
  intake_temp: [-40, 120],
  maf: [0, 655],
  battery: [5, 20],
  map: [0, 255],
  fuel_level: [0, 100],
};

function readTvFlag() {
  // Accept ?tv=1, ?tv=true, and tolerate accidental spaces like "?tv=1 "
  const raw = new URLSearchParams(location.search).get("tv");
  if (raw == null) return false;
  const v = String(raw).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "tv";
}

const state = {
  mode: null,
  tripId: null,
  cards: [],
  catalog: [], // full PID catalog from server
  history: {},
  supported: new Set(),
  liveKeys: new Set(), // keys with at least one validated sample this session
  pollTimer: null,
  ble: { device: null, characteristic: null, buffer: "" },
  pendingResolve: null,
  isTv: readTvFlag(),
  tvUrl: "",
  lastReading: null,
  reportSnapshot: null, // kept after disconnect so PDF can still be downloaded
  probeBusy: false,
  uiMode: "simulate", // "vehicle" | "simulate" — UI panels; sim can keep running under vehicle UI
  pdfBusy: false, // generating on server
  pdfPending: false, // ready blob waiting for user download / dismiss
  pdfObjectUrl: null,
  pdfFileName: "",
};

const $ = (id) => document.getElementById(id);
const connStatus = $("connStatus");
const connLabel = $("connLabel");
const cardsEl = $("cards");
const hint = $("hint");

const KPI_ICONS = {
  rpm: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8"/><path d="M12 12l4-3"/></svg>`,
  speed: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 16a8 8 0 0116 0"/><path d="M12 16V9l4 2"/></svg>`,
  coolant_temp: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 14.5V5a2 2 0 114 0v9.5a3.5 3.5 0 11-4 0z"/></svg>`,
  battery: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="7" width="16" height="10" rx="2"/><path d="M19 10h2v4h-2M8 11v2M12 11v2"/></svg>`,
  throttle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 19l14-14M8 19h11v-3"/></svg>`,
};

function setStatus(kind, label) {
  connStatus.classList.remove("live", "err");
  if (kind) connStatus.classList.add(kind);
  connLabel.textContent = label;
}

function fmtValue(key, v) {
  const decimals = key === "battery" || key === "maf" ? 2 : key === "rpm" ? 0 : 1;
  return Number(v).toFixed(decimals);
}

function validateValue(key, value) {
  if (value == null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const range = VALUE_RANGES[key];
  if (!range) return null;
  if (num < range[0] || num > range[1]) return null;
  return num;
}

function isValidDtc(code) {
  if (!code || typeof code !== "string") return false;
  const c = code.trim().toUpperCase();
  if (["P0000", "C0000", "B0000", "U0000"].includes(c)) return false;
  return /^[PCBU][0-9A-F]{4}$/.test(c);
}

function elmFailed(response) {
  const upper = String(response || "").toUpperCase();
  return ["NO DATA", "UNABLE TO CONNECT", "CAN ERROR", "BUS INIT", "STOPPED", "ERROR", "?", "TIMEOUT"]
    .some((t) => upper.includes(t));
}

function trendText(key, hist) {
  if (!hist || hist.length < 2) return { text: "First sample", cls: "flat" };
  if (hist.length < 4) return { text: `${hist.length} samples`, cls: "flat" };
  const a = hist[hist.length - 1];
  const b = hist[hist.length - 4];
  const delta = a - b;
  const abs = Math.abs(delta);
  if (abs < 0.4) return { text: "Stable", cls: "flat" };
  const up = delta > 0;
  if (key === "coolant_temp" && a > 105) return { text: "Above normal range", cls: "down" };
  if (key === "battery" && a < 12.2) return { text: "Below healthy idle voltage", cls: "down" };
  return {
    text: `${up ? "+" : ""}${delta.toFixed(key === "rpm" ? 0 : 1)} vs prior`,
    cls: up ? "up" : "down",
  };
}

function setSimBanner(on) {
  $("simBanner")?.classList.toggle("hidden", !on);
}

function clearLiveDisplay() {
  state.lastReading = null;
  state.supported = new Set();
  state.liveKeys = new Set();
  state.history = {};
  state.cards = [];
  setSimBanner(false);
  syncProbeButtons();
  renderVisibleSensors();
  drawMainChart();
  drawBarChart();
  renderFaults({ stored: [], pending: [], permanent: [] });
  updatePdfButton();
}

function sparkline(canvas, values, color = "#3b82f6") {
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 200;
  const h = canvas.clientHeight || 48;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (values.length < 2) return;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - ((v - min) / span) * (h - 8) - 4;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.stroke();
}

function normalizeScale(key, value) {
  const range = VALUE_RANGES[key];
  if (!range) return null;
  const [lo, hi] = range;
  return Math.max(0, Math.min(100, ((value - lo) / (hi - lo)) * 100));
}

function drawMainChart() {
  const canvas = $("mainChart");
  const empty = $("mainChartEmpty");
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 640;
  const h = 220;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const series = LINE_KEYS
    .filter((key) => (state.history[key] || []).length >= 2)
    .map((key, idx) => ({
      key,
      color: ["#3b82f6", "#60a5fa", "#93c5fd"][idx] || "#3b82f6",
      values: state.history[key],
      meta: state.catalog.find((c) => c.key === key),
    }));

  if ($("chartLegend")) {
    $("chartLegend").textContent = series.length
      ? series.map((s) => `${s.meta?.name || s.key} (scaled to range)`).join(" · ")
      : "No live series yet";
  }
  empty?.classList.toggle("hidden", series.length > 0);
  if (!series.length) return;

  ctx.strokeStyle = "rgba(255,255,255,0.06)";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = 16 + ((h - 36) * i) / 4;
    ctx.beginPath();
    ctx.moveTo(48, y);
    ctx.lineTo(w - 10, y);
    ctx.stroke();
  }

  let highlightX = null;
  series.forEach((s, si) => {
    const pts = s.values.map((v, i) => {
      const x = 48 + (i / Math.max(1, HISTORY - 1)) * (w - 58);
      const y = h - 20 - (normalizeScale(s.key, v) / 100) * (h - 36);
      return { x, y, v };
    });
    ctx.beginPath();
    pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    ctx.strokeStyle = s.color;
    ctx.lineWidth = si === 0 ? 2.5 : 1.8;
    ctx.stroke();
    if (si === 0) {
      const last = pts[pts.length - 1];
      highlightX = last.x;
      const grad = ctx.createLinearGradient(0, 16, 0, h - 20);
      grad.addColorStop(0, "rgba(37,99,235,0.35)");
      grad.addColorStop(1, "rgba(37,99,235,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(last.x - 10, 16, 20, h - 36);
      ctx.beginPath();
      ctx.arc(last.x, last.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = "#3b82f6";
      ctx.fill();
    }
  });

  ctx.fillStyle = "rgba(255,255,255,0.35)";
  ctx.font = "11px Inter, sans-serif";
  ["100%", "75%", "50%", "25%", "0%"].forEach((label, i) => {
    ctx.fillText(label, 4, 20 + ((h - 36) * i) / 4);
  });
  if (highlightX != null) {
    const latest = series[0];
    const v = latest.values[latest.values.length - 1];
    ctx.fillStyle = "#93c5fd";
    ctx.fillText(`${fmtValue(latest.key, v)} ${latest.meta?.unit || ""}`, highlightX - 24, 12);
  }
}

function drawBarChart() {
  const canvas = $("barChart");
  const empty = $("barChartEmpty");
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 360;
  const h = 220;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const reading = state.lastReading || {};
  const items = BAR_KEYS
    .map((key) => {
      const raw = validateValue(key, reading[key]);
      if (raw == null) return null;
      const meta = state.catalog.find((c) => c.key === key);
      return {
        key,
        label: meta?.name?.split(" ")[0] || key,
        unit: meta?.unit || "",
        value: raw,
        norm: normalizeScale(key, raw),
      };
    })
    .filter(Boolean);

  empty?.classList.toggle("hidden", items.length > 0);
  if ($("barLegend")) {
    $("barLegend").textContent = items.length ? `${items.length} live value${items.length === 1 ? "" : "s"}` : "Actual values only";
  }
  if (!items.length) return;

  const maxIdx = items.reduce((best, cur, idx, arr) => (cur.norm > arr[best].norm ? idx : best), 0);
  const barW = Math.min(42, (w - 40) / items.length - 12);
  items.forEach((item, i) => {
    const x = 24 + i * ((w - 30) / items.length);
    const barH = Math.max(4, (item.norm / 100) * (h - 56));
    const y = h - 36 - barH;
    const active = i === maxIdx;
    ctx.fillStyle = active ? "#2563eb" : "rgba(255,255,255,0.16)";
    if (active) {
      ctx.shadowColor = "rgba(37,99,235,0.55)";
      ctx.shadowBlur = 18;
    }
    roundRect(ctx, x, y, barW, barH, 8);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = "rgba(255,255,255,0.7)";
    ctx.font = "10px Inter, sans-serif";
    ctx.fillText(fmtValue(item.key, item.value), x - 2, y - 6);
    ctx.fillStyle = "rgba(255,255,255,0.45)";
    ctx.fillText(item.label.slice(0, 7), x - 2, h - 18);
    ctx.fillText(item.unit, x - 2, h - 6);
  });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function renderVisibleSensors() {
  const grid = $("kpiGrid");
  const cardsEmpty = $("cardsEmpty");

  if (grid) {
    grid.innerHTML = "";
    const kpiKeys = KPI_KEYS.filter((k) => state.liveKeys.has(k));
    if (!kpiKeys.length) {
      grid.innerHTML = `<div class="empty-note" id="kpiEmpty">Connect a scanner to show live vehicle sensors. Nothing is invented while disconnected.</div>`;
    } else {
      for (const key of kpiKeys) {
        const c = state.catalog.find((x) => x.key === key);
        if (!c) continue;
        const hist = state.history[key] || [];
        const latest = hist[hist.length - 1];
        if (latest == null) continue;
        const t = trendText(key, hist);
        const el = document.createElement("article");
        el.className = "kpi active";
        el.dataset.key = key;
        el.innerHTML = `
          <div class="kpi-top">
            <div class="kpi-label">${c.name}</div>
            <div class="kpi-icon">${KPI_ICONS[key] || ""}</div>
          </div>
          <div class="kpi-value" id="kpi-${key}">${fmtValue(key, latest)}<span class="kpi-unit">${c.unit}</span></div>
          <div class="kpi-trend ${t.cls}" id="kpi-trend-${key}">${t.text}</div>
        `;
        grid.appendChild(el);
      }
    }
  }

  state.cards = state.catalog.filter((c) => state.liveKeys.has(c.key));
  cardsEl.innerHTML = "";
  cardsEmpty?.classList.toggle("hidden", state.cards.length > 0);
  for (const c of state.cards) {
    state.history[c.key] = state.history[c.key] || [];
    const hist = state.history[c.key];
    const latest = hist[hist.length - 1];
    if (latest == null) continue;
    const el = document.createElement("article");
    el.className = "card active";
    el.dataset.key = c.key;
    el.dataset.name = c.name.toLowerCase();
    el.innerHTML = `
      <div class="card-top"><span class="card-name">${c.name}</span><span class="card-pid">PID ${c.pid}</span></div>
      <div class="card-value" id="val-${c.key}">${fmtValue(c.key, latest)}<span class="card-unit">${c.unit}</span></div>
      <canvas id="chart-${c.key}"></canvas>
      <p class="card-normal">${c.normal}</p>
    `;
    cardsEl.appendChild(el);
    sparkline($(`chart-${c.key}`), hist, c.color || "#3b82f6");
  }
}

function renderCardsMeta(cards) {
  state.catalog = cards;
  // Do not render speculative sensors until the ECU returns validated samples.
  renderVisibleSensors();
  renderProbeGrid();
}

function renderProbeGrid() {
  const grid = $("probeGrid");
  if (!grid) return;
  grid.innerHTML = "";
  for (const c of state.catalog) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "probe-chip";
    btn.dataset.key = c.key;
    btn.textContent = c.name;
    btn.title = `PID ${c.pid} · ${c.unit}`;
    btn.disabled = !state.mode;
    btn.addEventListener("click", () => probeSensor(c.key).catch((e) => {
      showProbeResult({
        ok: false,
        key: c.key,
        name: c.name,
        pid: c.pid,
        unit: c.unit,
        normal: c.normal,
        message: e.message || "Probe failed",
      });
    }));
    grid.appendChild(btn);
  }
  syncProbeButtons();
}

function syncProbeButtons() {
  const grid = $("probeGrid");
  if (!grid) return;
  const on = !!state.mode;
  grid.querySelectorAll(".probe-chip").forEach((btn) => {
    btn.disabled = !on || state.probeBusy;
  });
  const hintEl = $("probeHint");
  if (hintEl) {
    if (!state.mode) {
      hintEl.textContent = "Connect a scanner (or Simulation), then tap a sensor to read only that PID from the vehicle.";
    } else if (state.mode === "simulate") {
      hintEl.textContent = "Simulation mode — individual checks show the current synthetic value for that sensor.";
    } else {
      hintEl.textContent = "Tap any sensor to query only that PID. Useful when you want to verify one reading at a time.";
    }
  }
}

function showProbeResult(result) {
  const box = $("probeResult");
  if (!box) return;
  const grid = $("probeGrid");
  grid?.querySelectorAll(".probe-chip").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.key === result.key);
    if (btn.dataset.key === result.key) {
      btn.classList.toggle("ok", !!result.ok);
      btn.classList.toggle("fail", !result.ok);
    }
  });
  if (result.waiting) {
    box.innerHTML = `
      <div class="probe-result-main">
        <span class="probe-result-name">${result.name || result.key}</span>
        <span class="probe-result-pid">PID ${result.pid || "—"}</span>
      </div>
      <div class="probe-result-status wait">Reading…</div>
    `;
    return;
  }
  const valueHtml = result.ok && result.value != null
    ? `<div class="probe-result-value">${fmtValue(result.key, result.value)}<span class="unit">${result.unit || ""}</span></div>`
    : `<div class="probe-result-value" style="font-size:1.1rem;color:var(--muted)">No valid value</div>`;
  box.innerHTML = `
    <div class="probe-result-main">
      <span class="probe-result-name">${result.name || result.key}</span>
      <span class="probe-result-pid">PID ${result.pid || "—"}</span>
    </div>
    ${valueHtml}
    <p class="probe-result-meta">${result.normal || ""}</p>
    <div class="probe-result-status ${result.ok ? "ok" : "fail"}">${result.ok ? "Valid reading" : (result.message || "No data")}</div>
  `;
}

async function probeSensor(key) {
  const meta = state.catalog.find((c) => c.key === key);
  if (!meta) throw new Error("Unknown sensor");
  if (!state.mode) throw new Error("Connect a scanner or start Simulation first");
  if (state.probeBusy) throw new Error("Another individual check is still running");

  state.probeBusy = true;
  syncProbeButtons();
  showProbeResult({ waiting: true, key, name: meta.name, pid: meta.pid, unit: meta.unit });

  try {
    let value = null;
    let message = "No valid response";

    if (state.mode === "ble") {
      if (!state.ble.characteristic) throw new Error("Bluetooth not connected");
      if (key === "battery") {
        value = parseMode01(await bleSend("0142", 1200), "42");
        if (value == null) {
          const rv = await bleSend("ATRV", 900);
          if (!elmFailed(rv)) {
            const m = rv.match(/([\d.]+)\s*V?/i);
            if (m) value = validateValue("battery", parseFloat(m[1]));
          }
        }
      } else {
        value = parseMode01(await bleSend(`01${meta.pid}`, 1200), meta.pid);
      }
      message = value != null ? "OK" : "ECU returned no usable data for this PID";
    } else if (state.mode === "serial") {
      const res = await api("/api/serial/probe", {
        method: "POST",
        body: JSON.stringify({ key, pid: meta.pid }),
      });
      value = validateValue(key, res.value);
      message = res.message || message;
    } else if (state.mode === "simulate") {
      const r = await api("/api/simulate/reading");
      value = validateValue(key, r.reading?.[key]);
      message = value != null ? "Simulated sample" : "Not present in simulated frame";
    } else {
      throw new Error("Unsupported connection mode");
    }

    const ok = value != null;
    if (ok) {
      // Fold into the live cards so individual checks also update the dashboard
      updateReading({
        ...(state.lastReading || {}),
        [key]: value,
        source: state.mode,
        simulated: state.mode === "simulate",
        supported: [...state.supported],
        ts: Date.now() / 1000,
      });
    }

    showProbeResult({
      ok,
      key,
      name: meta.name,
      pid: meta.pid,
      unit: meta.unit,
      normal: meta.normal,
      value,
      message,
    });
  } finally {
    state.probeBusy = false;
    syncProbeButtons();
  }
}

function updateReading(reading) {
  if (!reading || reading.error) return;
  setSimBanner(!!(reading.simulated || reading.source === "simulate"));

  const next = { ...reading };
  if (Array.isArray(reading.supported)) {
    state.supported = new Set(reading.supported);
  }

  const liveNow = [];
  for (const c of state.catalog) {
    const validated = validateValue(c.key, reading[c.key]);
    if (validated == null) {
      delete next[c.key];
      continue;
    }
    next[c.key] = validated;
    liveNow.push(c.key);
    state.liveKeys.add(c.key);
    const hist = state.history[c.key] || (state.history[c.key] = []);
    hist.push(validated);
    if (hist.length > HISTORY) hist.shift();
  }
  next.live = liveNow;
  state.lastReading = next;
  state.reportSnapshot = {
    car_label: $("carLabel")?.value.trim() || "My car",
    source: next.source || state.mode,
    trip_id: state.tripId,
    simulated: next.source === "simulate" || state.mode === "simulate",
    reading: next,
    faults: collectFaultsFromDom(),
  };

  // Rebuild visible UI from confirmed live keys only
  const prevKeys = [...cardsEl.querySelectorAll(".card")].map((el) => el.dataset.key).join(",");
  const nextKeys = [...state.liveKeys].sort().join(",");
  if (prevKeys !== nextKeys) {
    renderVisibleSensors();
  } else {
    for (const key of state.liveKeys) {
      const c = state.catalog.find((x) => x.key === key);
      if (!c) continue;
      const hist = state.history[key] || [];
      const latest = hist[hist.length - 1];
      if (latest == null) continue;
      const shown = fmtValue(key, latest);
      const valEl = $(`val-${key}`);
      if (valEl) valEl.innerHTML = `${shown}<span class="card-unit">${c.unit}</span>`;
      const kpiVal = $(`kpi-${key}`);
      if (kpiVal) kpiVal.innerHTML = `${shown}<span class="kpi-unit">${c.unit}</span>`;
      const trendEl = $(`kpi-trend-${key}`);
      if (trendEl) {
        const t = trendText(key, hist);
        trendEl.textContent = t.text;
        trendEl.className = `kpi-trend ${t.cls}`;
      }
      sparkline($(`chart-${key}`), hist, c.color || "#3b82f6");
    }
  }
  drawMainChart();
  drawBarChart();
  updatePdfButton();
}

function renderFaults(faults) {
  const kinds = ["stored", "pending", "permanent"];
  let total = 0;
  for (const kind of kinds) {
    const list = (faults?.[kind] || []).filter((f) => isValidDtc(f.code || f));
    total += list.length;
    const ul = $(`fault${kind[0].toUpperCase()}${kind.slice(1)}`);
    if (!list.length) {
      ul.innerHTML = `<li class="muted">None reported by ECU</li>`;
      continue;
    }
    ul.innerHTML = list
      .map((f) => {
        const code = f.code || f;
        const meaning = f.meaning || "ECU reported this code.";
        return `<li><code>${code}</code><span class="meaning">${meaning}</span></li>`;
      })
      .join("");
  }
  const badge = $("faultBadge");
  badge.textContent = total ? `${total} code${total === 1 ? "" : "s"}` : "No codes";
  badge.classList.toggle("has", total > 0);
  const clearBtn = $("btnClearCodes");
  if (clearBtn) clearBtn.disabled = !state.mode || state.mode === "simulate" || state.isTv;
  if (state.reportSnapshot) {
    state.reportSnapshot.faults = {
      stored: (faults?.stored || []).filter((f) => isValidDtc(f.code || f)),
      pending: (faults?.pending || []).filter((f) => isValidDtc(f.code || f)),
      permanent: (faults?.permanent || []).filter((f) => isValidDtc(f.code || f)),
    };
  }
  updatePdfButton();
}

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) throw new Error((await res.text()) || res.statusText);
  return res.json();
}

async function publishHostStatus(extra = {}) {
  if (state.isTv) return;
  try {
    await api("/api/live/status", {
      method: "POST",
      body: JSON.stringify({
        connected: !!state.mode,
        mode: state.mode,
        label: connLabel.textContent,
        ...extra,
      }),
    });
  } catch (_) {}
}

async function startTrip(source) {
  const data = await api("/api/trips/start", {
    method: "POST",
    body: JSON.stringify({
      car_label: $("carLabel")?.value.trim() || "My car",
      source,
    }),
  });
  state.tripId = data.trip_id;
  $("tripMeta").textContent = `Active trip #${state.tripId}`;
}

function updatePdfButton() {
  const btn = $("btnPdf");
  if (!btn) return;
  const snap = state.reportSnapshot;
  const hasData = Boolean(
    snap &&
      ((snap.reading && Object.keys(snap.reading).some((k) => VALUE_RANGES[k])) ||
        Object.values(snap.faults || {}).some((list) => list?.length))
  );
  btn.disabled = state.isTv || !hasData || state.pdfBusy || state.pdfPending;
  if (state.pdfBusy) btn.textContent = "Preparing PDF…";
  else if (state.pdfPending) btn.textContent = "Report ready…";
  else btn.textContent = "Download PDF report";
}

function pdfLockActive() {
  return state.pdfBusy || state.pdfPending;
}

function clearPdfObjectUrl() {
  if (state.pdfObjectUrl) {
    try { URL.revokeObjectURL(state.pdfObjectUrl); } catch (_) {}
  }
  state.pdfObjectUrl = null;
  state.pdfFileName = "";
}

function setPdfBusyDialog({ title, message, spinning, showDownload, showClose }) {
  const dlg = $("pdfBusyDialog");
  if (!dlg) return;
  if ($("pdfBusyTitle")) $("pdfBusyTitle").textContent = title;
  if ($("pdfBusyMessage")) $("pdfBusyMessage").textContent = message;
  $("pdfBusySpinner")?.classList.toggle("hidden", !spinning);
  $("btnPdfBusyDownload")?.classList.toggle("hidden", !showDownload);
  $("btnPdfBusyClose")?.classList.toggle("hidden", !showClose);
  if (!dlg.open && dlg.showModal) dlg.showModal();
}

function closePdfBusyDialog() {
  const dlg = $("pdfBusyDialog");
  if (dlg?.open) dlg.close();
  state.pdfBusy = false;
  state.pdfPending = false;
  clearPdfObjectUrl();
  updatePdfButton();
}

function triggerPendingPdfDownload() {
  if (!state.pdfObjectUrl) return false;
  const a = document.createElement("a");
  a.href = state.pdfObjectUrl;
  a.download = state.pdfFileName || `car-check-report-${Date.now()}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  return true;
}

function finishPdfPendingAfterDownload() {
  // Keep lock briefly so a refresh mid-save is still warned, then release
  state.pdfBusy = false;
  state.pdfPending = false;
  setPdfBusyDialog({
    title: "Download started",
    message: "Your PDF report download has started. You can safely stay on this page.",
    spinning: false,
    showDownload: false,
    showClose: true,
  });
  clearPdfObjectUrl();
  updatePdfButton();
}

async function downloadPdfReport() {
  if (state.pdfBusy) {
    setPdfBusyDialog({
      title: "Report still generating",
      message: "Please wait — do not refresh. The PDF is still being prepared.",
      spinning: true,
      showDownload: false,
      showClose: false,
    });
    return;
  }
  if (state.pdfPending && state.pdfObjectUrl) {
    setPdfBusyDialog({
      title: "Report ready to download",
      message: "Your PDF is ready. Click Download report. Do not refresh until it finishes.",
      spinning: false,
      showDownload: true,
      showClose: true,
    });
    return;
  }

  const btn = $("btnPdf");
  state.pdfBusy = true;
  state.pdfPending = false;
  clearPdfObjectUrl();
  updatePdfButton();
  setPdfBusyDialog({
    title: "Preparing PDF report",
    message: "Please wait — do not refresh or leave this page until the download finishes.",
    spinning: true,
    showDownload: false,
    showClose: false,
  });

  try {
    const snap = state.reportSnapshot || {};
    const faults = snap.faults?.stored || snap.faults?.pending || snap.faults?.permanent
      ? snap.faults
      : collectFaultsFromDom();
    const simulated = Boolean(
      snap.simulated || state.mode === "simulate" || state.lastReading?.source === "simulate"
    );
    const source = snap.source || state.lastReading?.source || state.mode || "ble";
    const reading = { ...(snap.reading || state.lastReading || {}) };
    const payload = {
      car_label: $("carLabel")?.value.trim() || snap.car_label || "My car",
      source,
      trip_id: snap.trip_id ?? state.tripId,
      simulated,
      notes: simulated
        ? "Generated while Simulation mode was active. Values are demo data, not vehicle OBD."
        : "Snapshot of validated live readings from this session. Re-check before any repair decision.",
      reading,
      faults,
    };
    const res = await fetch("/api/report/pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    state.pdfBusy = false;
    state.pdfPending = true;
    state.pdfObjectUrl = URL.createObjectURL(blob);
    state.pdfFileName = `car-check-report-${Date.now()}.pdf`;
    updatePdfButton();
    setPdfBusyDialog({
      title: "Report ready to download",
      message: "PDF is ready. Click Download report. Do not refresh the page until the file is saved.",
      spinning: false,
      showDownload: true,
      showClose: true,
    });
  } catch (e) {
    state.pdfBusy = false;
    state.pdfPending = false;
    clearPdfObjectUrl();
    closePdfBusyDialog();
    updatePdfButton();
    alert(e.message || "Could not build PDF report");
  } finally {
    if (btn && !state.pdfBusy && !state.pdfPending) {
      btn.textContent = "Download PDF report";
      updatePdfButton();
    }
  }
}

function collectFaultsFromDom() {
  const out = { stored: [], pending: [], permanent: [] };
  for (const kind of Object.keys(out)) {
    const ul = $(`fault${kind[0].toUpperCase()}${kind.slice(1)}`);
    if (!ul) continue;
    ul.querySelectorAll("li code").forEach((codeEl) => {
      const code = codeEl.textContent.trim();
      const meaning = codeEl.parentElement?.querySelector(".meaning")?.textContent?.trim() || "";
      if (code) out[kind].push({ code, meaning });
    });
  }
  return out;
}

async function refreshTrips() {
  if (state.isTv) return;
  const trips = await api("/api/trips?limit=12");
  const body = $("tripBody");
  // Extra client guard: never render simulation dummy rows
  const real = trips.filter(
    (t) => t.source !== "simulate" && t.car_label !== "Simulated car"
  );
  if (!real.length) {
    body.innerHTML = `<tr><td colspan="6" class="muted">No real vehicle trips yet. Simulation sessions are not saved here.</td></tr>`;
    return;
  }
  body.innerHTML = real
    .map((t) => {
      let summary = "—";
      try {
        const s = JSON.parse(t.summary_json || "{}");
        if (s.samples) summary = `${s.samples} samples · avg ${s.avg_speed ?? "—"} km/h`;
        else if (!t.ended_at) summary = "Recording…";
      } catch (_) {}
      const live = !t.ended_at;
      return `<tr data-search="${(t.car_label || "").toLowerCase()} ${t.source || ""}">
        <td>${t.id}</td>
        <td>${(t.started_at || "").replace("T", " ").slice(0, 19)}</td>
        <td>${t.source || ""}</td>
        <td>${t.car_label || ""}</td>
        <td><span class="status-chip ${live ? "on" : "off"}">${live ? "Live" : "Ended"}</span></td>
        <td>${summary} · <a class="trip-pdf" href="/api/trips/${t.id}/report.pdf" target="_blank" rel="noopener">PDF</a></td>
      </tr>`;
    })
    .join("");
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

async function disconnectAll({ resumeSim = false } = {}) {
  const wasReal = state.mode === "ble" || state.mode === "serial";
  stopPolling();
  if (state.tripId) {
    try { await api(`/api/trips/${state.tripId}/end`, { method: "POST" }); } catch (_) {}
  }
  if (state.mode === "simulate") {
    try { await api("/api/simulate/stop", { method: "POST" }); } catch (_) {}
  }
  if (state.mode === "serial") {
    try { await api("/api/serial/disconnect", { method: "POST" }); } catch (_) {}
  }
  if (state.ble.device?.gatt?.connected) state.ble.device.gatt.disconnect();
  state.mode = null;
  state.tripId = null;
  state.ble = { device: null, characteristic: null, buffer: "" };
  if ($("btnDisconnect")) $("btnDisconnect").disabled = true;
  if ($("btnClearCodes")) $("btnClearCodes").disabled = true;
  if ($("btnSim")) $("btnSim").textContent = "Start simulation";
  setStatus(null, "Disconnected");
  $("tripMeta").textContent = "No active trip";
  clearLiveDisplay();
  await publishHostStatus({ connected: false, label: "Disconnected", reading: null });
  await refreshTrips();
  // After leaving a real scanner, bring the live preview back
  if ((resumeSim || wasReal) && !state.isTv) {
    await startSim({ forceRestart: true });
    applyUiMode("simulate", { silent: true });
  } else {
    syncModeToggle();
  }
}

function setTvMode(on) {
  state.isTv = on;
  document.body.classList.toggle("tv-mode", on);
  if (on) {
    history.replaceState({}, "", `${location.pathname || "/"}?tv=1`);
    stopPolling();
    state.mode = "tv";
    setStatus(null, "TV mirror");
    $("tvBanner")?.classList.remove("hidden");
    startTvMirror();
  } else {
    stopPolling();
    location.href = location.pathname || "/";
  }
}

async function pollTvLiveOnce() {
  const wait = $("tvWait");
  try {
    const live = await api("/api/live");
    const hasReading =
      live &&
      live.connected &&
      live.reading &&
      !live.reading.error &&
      typeof live.reading === "object";

    // Ignore stale snapshots older than 15s (host stopped)
    const ageMs = live.updated_at ? Date.now() - Number(live.updated_at) * 1000 : 0;
    const fresh = !live.updated_at || ageMs < 15000 || live.mode === "simulate";

    if (hasReading && fresh) {
      setStatus("live", live.label || "Live from host");
      if (wait) wait.textContent = live.label || "Live";
      updateReading(live.reading);
      renderFaults(live.faults || { stored: [], pending: [], permanent: [] });
      $("tripMeta").textContent = live.trip_id
        ? `Mirroring trip #${live.trip_id}`
        : "Live mirror";
      return true;
    }

    setStatus(null, "Waiting for host");
    if (wait) {
      wait.textContent = "Waiting for host… Open the main page and Connect scanner / Simulation";
    }
    return false;
  } catch (_) {
    setStatus("err", "TV link lost — is the server running on :8000?");
    if (wait) wait.textContent = "Cannot reach /api/live";
    return false;
  }
}

function startTvMirror() {
  stopPolling();
  state.mode = "tv";
  document.body.classList.add("tv-mode");
  $("tvBanner")?.classList.remove("hidden");
  // Immediate first paint, then steady poll
  pollTvLiveOnce();
  state.pollTimer = setInterval(() => {
    if (!state.isTv) return;
    pollTvLiveOnce();
  }, 400);
}

function buildLiveTvUrl(meta = {}) {
  // Exact local/dev TV link users expect: http://127.0.0.1:8000/?tv=1
  const origin = String(location.origin || meta.public_origin || "http://127.0.0.1:8000")
    .trim()
    .replace(/\/$/, "");
  return `${origin}/?tv=1`;
}

function renderTvQr(url) {
  const img = $("castQr");
  if (!img) return;
  // Encode the exact public URL the TV must open
  img.alt = `QR for ${url}`;
  img.src = `https://api.qrserver.com/v1/create-qr-code/?size=160x160&margin=8&bgcolor=ffffff&color=0a0a0a&data=${encodeURIComponent(url)}`;
}

async function setupCastBox(meta) {
  if (state.isTv) return;
  const preferred = buildLiveTvUrl(meta);
  state.tvUrl = preferred;
  if ($("castUrl")) $("castUrl").textContent = preferred;
  if ($("btnOpenTv")) $("btnOpenTv").href = preferred;
  renderTvQr(preferred);
  if ($("footNet")) $("footNet").textContent = preferred.replace(/^https?:\/\//, "");
  if ($("profileMeta")) {
    $("profileMeta").textContent = meta.vercel ? "Admin · Vercel HTTPS" : "Admin · ELM327";
  }
  if ($("btnSerial") && meta.serial_available === false) {
    $("btnSerial").classList.add("hidden");
    $("btnSerial").disabled = true;
  }
  const warn = $("castWarn");
  if (warn) {
    const needsUpstash = meta.vercel && meta.live_store === "memory";
    warn.classList.toggle("hidden", !needsUpstash);
    warn.textContent = needsUpstash
      ? "Vercel TV sync: add UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN in project env, then redeploy."
      : "";
  }
  if (hint && meta.vercel) {
    hint.textContent =
      "Hosted on HTTPS — Bluetooth works in Chrome/Edge on this URL. Phone connects scanner; TV opens the QR link.";
  }
}

function tickClock() {
  const now = new Date();
  if ($("clockTime")) {
    $("clockTime").textContent = now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  }
  if ($("clockDate")) {
    $("clockDate").textContent = now.toLocaleDateString([], {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }
}

/* ---------------- Simulation ---------------- */
async function startSim({ preserveUi = false, forceRestart = false } = {}) {
  // Already previewing — do not wipe charts/KPIs just because the toggle moved
  if (state.mode === "simulate" && state.pollTimer && !forceRestart) {
    if (!preserveUi) applyUiMode("simulate", { silent: true });
    else syncModeToggle();
    if ($("btnSim")) $("btnSim").textContent = "Simulation running";
    setSimBanner(true);
    setStatus("live", "Simulation (not a vehicle)");
    syncProbeButtons();
    return;
  }

  stopPolling();
  if (state.mode && state.mode !== "simulate") {
    await disconnectAll({ resumeSim: false });
  } else if (state.mode === "simulate") {
    try { await api("/api/simulate/stop", { method: "POST", body: "{}" }); } catch (_) {}
    stopPolling();
  }

  const data = await api("/api/simulate/start", { method: "POST", body: "{}" });
  state.mode = "simulate";
  state.supported = new Set();
  state.liveKeys = new Set();
  state.history = {};
  state.tripId = null;
  if (!preserveUi) applyUiMode("simulate", { silent: true });
  else syncModeToggle();
  $("tripMeta").textContent = "Simulation only — not saved to trips";
  if ($("btnDisconnect")) $("btnDisconnect").disabled = false;
  if ($("btnSim")) $("btnSim").textContent = "Simulation running";
  setStatus("live", "Simulation (not a vehicle)");
  setSimBanner(true);
  syncProbeButtons();
  renderFaults(data.faults || { stored: [], pending: [], permanent: [] });
  if (hint) hint.textContent = "Simulation only — values are synthetic. Connect a real scanner for accurate vehicle data.";
  await publishHostStatus({
    connected: true,
    mode: "simulate",
    faults: data.faults,
    label: "Simulation (not a vehicle)",
  });

  stopPolling();
  state.pollTimer = setInterval(async () => {
    if (state.mode !== "simulate") return;
    try {
      const r = await api("/api/simulate/reading");
      if (r.trip_id && !state.tripId) state.tripId = r.trip_id;
      updateReading(r.reading);
      renderFaults(r.faults || { stored: [], pending: [], permanent: [] });
      setStatus("live", "Simulation (not a vehicle)");
    } catch (e) {
      const msg = String(e.message || e);
      // Auto-recover if a serverless instance lost in-memory sim state
      if (/Simulation not started/i.test(msg)) {
        try {
          const again = await api("/api/simulate/start", { method: "POST", body: "{}" });
          state.tripId = again.trip_id || state.tripId;
          return;
        } catch (_) {}
      }
      setStatus("err", msg);
    }
  }, 400);
}

/* ---------------- Serial ---------------- */
async function loadPorts() {
  const ports = await api("/api/serial/ports");
  const sel = $("portSelect");
  sel.innerHTML = ports.length
    ? ports.map((p) => `<option value="${p.device}">${p.device} — ${p.description}</option>`).join("")
    : `<option value="">No COM ports found</option>`;
}

async function connectSerial() {
  const port = $("portSelect").value;
  if (!port) {
    alert("No COM port selected. Pair the adapter in Windows Bluetooth settings first.");
    return;
  }
  await disconnectAll();
  const baud = Number($("baudSelect").value);
  setStatus(null, "Opening serial…");
  const data = await api("/api/serial/connect", {
    method: "POST",
    body: JSON.stringify({ port, baud }),
  });
  state.mode = "serial";
  applyUiMode("vehicle", { silent: true });
  syncModeToggle();
  state.tripId = data.trip_id;
  state.supported = new Set(data.supported || []);
  $("tripMeta").textContent = `Active trip #${state.tripId} (serial)`;
  $("btnDisconnect").disabled = false;
  setStatus("live", `Serial ${port}`);
  syncProbeButtons();
  renderFaults(data.faults || {});
  if (data.latest) updateReading(data.latest);
  if (hint) hint.textContent = "Serial connected. TV on the same Wi‑Fi can open the TV link.";
  stopPolling();
  state.pollTimer = setInterval(async () => {
    try {
      const r = await api("/api/serial/reading");
      updateReading(r.reading);
      renderFaults(r.faults);
    } catch (e) {
      setStatus("err", e.message);
    }
  }, 500);
}

/* ---------------- BLE ---------------- */
const ELM_SERVICE_UUIDS = [
  "0000fff0-0000-1000-8000-00805f9b34fb",
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
];
const ELM_CHAR_CANDIDATES = [
  "0000fff1-0000-1000-8000-00805f9b34fb",
  "0000fff2-0000-1000-8000-00805f9b34fb",
  "0000ffe1-0000-1000-8000-00805f9b34fb",
];

function onBleNotify(event) {
  const value = event.target.value;
  let chunk = "";
  for (let i = 0; i < value.byteLength; i++) chunk += String.fromCharCode(value.getUint8(i));
  state.ble.buffer += chunk;
  if (state.ble.buffer.includes(">") && state.pendingResolve) {
    const full = state.ble.buffer;
    state.ble.buffer = "";
    const resolve = state.pendingResolve;
    state.pendingResolve = null;
    resolve(full);
  }
}

async function bleSend(cmd, timeoutMs = 2000) {
  const encoder = new TextEncoder();
  state.ble.buffer = "";
  const wait = new Promise((resolve) => {
    state.pendingResolve = resolve;
    setTimeout(() => {
      if (state.pendingResolve === resolve) {
        state.pendingResolve = null;
        resolve(state.ble.buffer || "TIMEOUT");
      }
    }, timeoutMs);
  });
  const payload = encoder.encode(cmd + "\r");
  const ch = state.ble.characteristic;
  if (ch.properties.writeWithoutResponse) await ch.writeValueWithoutResponse(payload);
  else await ch.writeValue(payload);
  return wait;
}

function parseMode01(response, pid) {
  if (elmFailed(response)) return null;
  const clean = response.replace(/SEARCHING\.\.\./gi, " ").replace(/[\r\n>]/g, " ");
  const parts = clean.split(/\s+/).filter((p) => /^[0-9A-Fa-f]+$/.test(p));
  for (let i = 0; i < parts.length - 2; i++) {
    if (parts[i].toUpperCase() === "41" && parts[i + 1].toUpperCase() === pid.toUpperCase()) {
      const data = parts.slice(i + 2).map((x) => parseInt(x, 16));
      return decodePid(pid, data[0], data[1] || 0);
    }
  }
  return null;
}

function decodePid(pid, a, b = 0) {
  let key = null;
  let raw = null;
  switch (pid.toUpperCase()) {
    case "0C": key = "rpm"; raw = ((a * 256) + b) / 4; break;
    case "0D": key = "speed"; raw = a; break;
    case "04": key = "engine_load"; raw = (a * 100) / 255; break;
    case "05": key = "coolant_temp"; raw = a - 40; break;
    case "11": key = "throttle"; raw = (a * 100) / 255; break;
    case "0F": key = "intake_temp"; raw = a - 40; break;
    case "10": key = "maf"; raw = ((a * 256) + b) / 100; break;
    case "42": key = "battery"; raw = ((a * 256) + b) / 1000; break;
    case "0B": key = "map"; raw = a; break;
    case "2F": key = "fuel_level"; raw = (a * 100) / 255; break;
    default: return null;
  }
  return validateValue(key, raw);
}

function parseSupport(response, base) {
  const clean = response.replace(/[\r\n>]/g, " ");
  const parts = clean.split(/\s+/).filter((p) => /^[0-9A-Fa-f]+$/.test(p));
  const out = [];
  for (let i = 0; i < parts.length - 5; i++) {
    if (parts[i].toUpperCase() === "41" && parts[i + 1].toUpperCase() === base) {
      const bytes = parts.slice(i + 2, i + 6).map((x) => parseInt(x, 16));
      for (let bi = 0; bi < 4; bi++) {
        for (let bit = 0; bit < 8; bit++) {
          if (bytes[bi] & (1 << (7 - bit))) {
            const n = base === "00" ? bi * 8 + bit + 1
              : base === "20" ? 0x20 + bi * 8 + bit + 1
              : 0x40 + bi * 8 + bit + 1;
            out.push(n.toString(16).toUpperCase().padStart(2, "0"));
          }
        }
      }
      break;
    }
  }
  return out;
}

function decodeDtc(a, b) {
  if (a === 0 && b === 0) return null;
  const letters = "PCBU";
  const letter = letters[(a & 0xc0) >> 6];
  const code = `${letter}${((a & 0x30) >> 4).toString(16)}${(a & 0x0f).toString(16)}${((b & 0xf0) >> 4).toString(16)}${(b & 0x0f).toString(16)}`.toUpperCase();
  return isValidDtc(code) ? code : null;
}

function parseDtcs(response) {
  if (/NO DATA/i.test(response || "")) return [];
  if (elmFailed(response) && !/NO DATA/i.test(response || "")) return [];
  const clean = response.replace(/[\r\n>]/g, " ");
  const parts = clean.split(/\s+/).filter((p) => /^[0-9A-Fa-f]+$/.test(p));
  const codes = [];
  for (let i = 0; i < parts.length; i++) {
    const h = parts[i].toUpperCase();
    if (["43", "47", "4A"].includes(h)) {
      let j = i + 1;
      if (j < parts.length && parts[j].length <= 2 && parseInt(parts[j], 16) <= 16) j += 1;
      while (j + 1 < parts.length) {
        const code = decodeDtc(parseInt(parts[j], 16), parseInt(parts[j + 1], 16));
        if (isValidDtc(code) && !codes.includes(code)) codes.push(code);
        j += 2;
      }
      break;
    }
  }
  return codes;
}

async function findWritableChar(server) {
  let services = [];
  try {
    services = await server.getPrimaryServices();
  } catch (_) {
    for (const uuid of ELM_SERVICE_UUIDS) {
      try { services.push(await server.getPrimaryService(uuid)); } catch (_) {}
    }
  }
  for (const service of services) {
    const chars = await service.getCharacteristics();
    for (const ch of chars) {
      const p = ch.properties;
      if ((p.write || p.writeWithoutResponse) && p.notify) return ch;
    }
    for (const ch of chars) {
      if (ch.properties.write || ch.properties.writeWithoutResponse) return ch;
    }
  }
  for (const service of services) {
    for (const uuid of ELM_CHAR_CANDIDATES) {
      try { return await service.getCharacteristic(uuid); } catch (_) {}
    }
  }
  throw new Error("No writable BLE characteristic found on scanner");
}

async function pickBleDevice() {
  const optionalServices = [
    ...ELM_SERVICE_UUIDS,
    "0000ffe0-0000-1000-8000-00805f9b34fb",
    "000018f0-0000-1000-8000-00805f9b34fb",
  ];
  try {
    return await navigator.bluetooth.requestDevice({
      filters: [
        { namePrefix: "OBD" },
        { namePrefix: "OBDII" },
        { namePrefix: "VEEPEAK" },
        { namePrefix: "Vgate" },
        { namePrefix: "BLE" },
        { namePrefix: "IOS-Vlink" },
        { services: ["0000fff0-0000-1000-8000-00805f9b34fb"] },
        { services: ["0000ffe0-0000-1000-8000-00805f9b34fb"] },
      ],
      optionalServices,
    });
  } catch (_) {
    return navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices });
  }
}

async function connectBle() {
  if (!navigator.bluetooth) {
    alert("Bluetooth needs Google Chrome or Edge on this device. Use that as the host, then open the TV link on your TV.");
    return;
  }
  await disconnectAll();
  setStatus(null, "Pick scanner…");
  const device = await pickBleDevice();
  if (hint) hint.textContent = `Connecting to ${device.name || "OBD device"}…`;
  const server = await device.gatt.connect();
  const characteristic = await findWritableChar(server);
  if (characteristic.properties.notify) {
    await characteristic.startNotifications();
    characteristic.addEventListener("characteristicvaluechanged", onBleNotify);
  }
  state.ble.device = device;
  state.ble.characteristic = characteristic;
  device.addEventListener("gattserverdisconnected", () => {
    setStatus("err", "Bluetooth disconnected");
    publishHostStatus({ connected: false, label: "Bluetooth disconnected" });
    stopPolling();
  });

  for (const [cmd, wait] of [["ATZ", 1500], ["ATE0", 300], ["ATL0", 200], ["ATS0", 200], ["ATH0", 200], ["ATSP0", 800]]) {
    await bleSend(cmd, wait + 500);
    await sleep(wait);
  }

  const pidMeta = Object.fromEntries(state.catalog.map((c) => [c.pid, c.key]));
  const supportedKeys = new Set();
  for (const supportPid of ["00", "20", "40"]) {
    const resp = await bleSend(`01${supportPid}`, 1500);
    if (elmFailed(resp) && supportPid !== "00") break;
    const pids = parseSupport(resp, supportPid);
    if (!pids.length && supportPid !== "00") break;
    for (const p of pids) if (pidMeta[p]) supportedKeys.add(pidMeta[p]);
  }

  // Probe battery; include only when a valid voltage is actually returned
  let battProbe = parseMode01(await bleSend("0142", 900), "42");
  if (battProbe == null) {
    const rv = await bleSend("ATRV", 900);
    if (!elmFailed(rv)) {
      const m = rv.match(/([\d.]+)\s*V?/i);
      if (m) battProbe = validateValue("battery", parseFloat(m[1]));
    }
  }
  if (battProbe != null) supportedKeys.add("battery");
  else supportedKeys.delete("battery");
  state.supported = supportedKeys;
  state.liveKeys = new Set();
  state.history = {};

  const stored = parseDtcs(await bleSend("03", 1500)).filter(isValidDtc);
  const pending = parseDtcs(await bleSend("07", 1500)).filter(isValidDtc);
  const permanent = parseDtcs(await bleSend("0A", 1500)).filter(isValidDtc);
  const explained = await api("/api/faults", {
    method: "POST",
    body: JSON.stringify({ stored, pending, permanent }),
  });
  renderFaults(explained);

  await startTrip("ble");
  state.mode = "ble";
  applyUiMode("vehicle", { silent: true });
  syncModeToggle();
  setSimBanner(false);
  $("btnDisconnect").disabled = false;
  setStatus("live", device.name || "BLE OBD");
  syncProbeButtons();
  if (hint) {
    hint.textContent = supportedKeys.size
      ? `Connected. ECU reports ${supportedKeys.size} readable PID(s). Cards appear only after a valid sample.`
      : "Connected, but no standard PIDs were confirmed yet. Check ignition ON and scanner fit.";
  }
  await publishHostStatus({ faults: explained, label: device.name || "BLE OBD" });

  const pidByKey = Object.fromEntries(state.catalog.map((c) => [c.key, c.pid]));
  stopPolling();
  state.pollTimer = setInterval(async () => {
    if (!state.ble.characteristic) return;
    const reading = {
      supported: [...state.supported],
      source: "ble",
      simulated: false,
      ts: Date.now() / 1000,
    };
    try {
      for (const key of state.supported) {
        const pid = pidByKey[key];
        if (!pid && key !== "battery") continue;
        if (key === "battery") {
          let val = parseMode01(await bleSend("0142", 900), "42");
          if (val == null) {
            const rv = await bleSend("ATRV", 900);
            if (!elmFailed(rv)) {
              const m = rv.match(/([\d.]+)\s*V?/i);
              if (m) val = validateValue("battery", parseFloat(m[1]));
            }
          }
          if (val != null) reading.battery = Math.round(val * 100) / 100;
          continue;
        }
        const val = parseMode01(await bleSend(`01${pid}`, 800), pid);
        if (val != null) {
          reading[key] = key === "rpm" ? Math.round(val) : Math.round(val * 10) / 10;
        }
      }
      updateReading(reading);
      api("/api/readings", {
        method: "POST",
        body: JSON.stringify({ trip_id: state.tripId, payload: reading }),
      }).catch(() => {});
    } catch (e) {
      setStatus("err", e.message || "BLE read error");
    }
  }, 1200);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function openBleGuide() {
  const dlg = $("bleGuide");
  if (dlg?.showModal) dlg.showModal();
  else connectBle().catch((e) => { setStatus("err", e.message); alert(e.message); });
}

function filterSensors(q) {
  const query = (q || "").trim().toLowerCase();
  cardsEl.querySelectorAll(".card").forEach((card) => {
    const hay = `${card.dataset.key} ${card.dataset.name}`;
    card.style.display = !query || hay.includes(query) ? "" : "none";
  });
}

function syncModeToggle() {
  // Single source of truth: state.uiMode → knob, labels, panels, hint
  const simOn = state.uiMode === "simulate";
  const toggle = $("modeToggle");
  if (toggle) {
    toggle.setAttribute("aria-checked", simOn ? "true" : "false");
    toggle.dataset.mode = state.uiMode;
    toggle.title = simOn
      ? "Simulation selected — click for OBD scanner (stops demo data)"
      : "OBD scanner selected — click to return to Simulation preview";
  }
  $("modeLabelVehicle")?.classList.toggle("active", !simOn);
  $("modeLabelSim")?.classList.toggle("active", simOn);
  $("modePanelVehicle")?.classList.toggle("hidden", simOn);
  $("modePanelSim")?.classList.toggle("hidden", !simOn);

  const hintEl = $("modeToggleHint");
  if (!hintEl) return;
  if (simOn) {
    hintEl.textContent = state.mode === "simulate"
      ? "Live preview running — switch to OBD scanner to use real vehicle data"
      : "Demo mode — tap Start simulation for a live preview";
  } else if (state.mode === "ble" || state.mode === "serial") {
    hintEl.textContent = "Live vehicle data from your OBD scanner";
  } else {
    hintEl.textContent = "Demo data stopped — Connect OBD scanner for real readings";
  }
}

async function stopSimulationPreview() {
  // Clear dummy/simulated readings when user chooses OBD scanner mode
  stopPolling();
  if (state.mode === "simulate") {
    try { await api("/api/simulate/stop", { method: "POST", body: "{}" }); } catch (_) {}
  }
  if (state.mode === "simulate" || state.mode == null) {
    state.mode = null;
    state.tripId = null;
    if ($("btnDisconnect")) $("btnDisconnect").disabled = true;
    if ($("btnClearCodes")) $("btnClearCodes").disabled = true;
    if ($("btnSim")) $("btnSim").textContent = "Start simulation";
    setStatus(null, "Waiting for OBD scanner");
    $("tripMeta").textContent = "No active trip";
    clearLiveDisplay();
    setSimBanner(false);
    syncProbeButtons();
    await publishHostStatus({
      connected: false,
      mode: null,
      label: "Waiting for OBD scanner",
      reading: null,
    });
  }
  syncModeToggle();
}

function applyUiMode(mode, { silent = false } = {}) {
  const next = mode === "simulate" ? "simulate" : "vehicle";
  const prev = state.uiMode;
  state.uiMode = next;
  document.body.dataset.uiMode = next;
  syncModeToggle();

  if (silent) return;

  if (next === "simulate") {
    // Resume beautiful live preview
    if (state.mode !== "ble" && state.mode !== "serial") {
      startSim({ preserveUi: true }).catch(console.error);
    }
  } else if (next === "vehicle" && prev !== "vehicle") {
    // OBD mode: stop dummy data immediately until a real scanner connects
    if (state.mode === "simulate") {
      stopSimulationPreview().catch(console.error);
    } else {
      syncModeToggle();
    }
  }
}

function flipUiMode() {
  applyUiMode(state.uiMode === "simulate" ? "vehicle" : "simulate");
}

async function openSerialControls() {
  applyUiMode("vehicle", { silent: true });
  $("serialBar")?.classList.remove("hidden");
  $("panel-connect")?.scrollIntoView({ behavior: "smooth", block: "start" });
  try { await loadPorts(); } catch (e) { alert(e.message); }
}

/* ---------------- Wire UI ---------------- */
$("modeToggle")?.addEventListener("click", (e) => {
  e.preventDefault();
  flipUiMode();
});
$("modeToggle")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    flipUiMode();
  }
});
$("modeLabelVehicle")?.addEventListener("click", () => applyUiMode("vehicle"));
$("modeLabelSim")?.addEventListener("click", () => applyUiMode("simulate"));
$("btnGuideGo")?.addEventListener("click", () => {
  $("bleGuide").close();
  connectBle().catch((e) => { setStatus("err", e.message); alert(e.message); });
});
$("btnGuideCancel")?.addEventListener("click", () => $("bleGuide").close());
$("btnSim")?.addEventListener("click", () => {
  applyUiMode("simulate", { silent: true });
  startSim({ forceRestart: state.mode === "simulate" }).catch((e) => {
    setStatus("err", e.message);
    alert(e.message);
  });
});
$("btnBle")?.addEventListener("click", () => {
  applyUiMode("vehicle", { silent: true });
  openBleGuide();
});
$("btnSerialHero")?.addEventListener("click", () => openSerialControls().catch(console.error));
$("btnSerial")?.addEventListener("click", () => openSerialControls().catch(console.error));
$("btnSerialGo")?.addEventListener("click", () => connectSerial().catch((e) => { setStatus("err", e.message); alert(e.message); }));
$("btnDisconnect")?.addEventListener("click", () => {
  // Leaving real OBD resumes the live preview; stopping simulation stays off
  const resumeSim = state.mode === "ble" || state.mode === "serial";
  disconnectAll({ resumeSim }).catch(console.error);
});
$("btnPdf")?.addEventListener("click", () => downloadPdfReport().catch(console.error));
$("btnPdfBusyDownload")?.addEventListener("click", () => {
  if (triggerPendingPdfDownload()) finishPdfPendingAfterDownload();
});
$("btnPdfBusyClose")?.addEventListener("click", () => {
  if (state.pdfBusy) return; // cannot dismiss while generating
  closePdfBusyDialog();
});
$("pdfBusyDialog")?.addEventListener("cancel", (e) => {
  // Block Esc while generating; allow dismiss only when pending/ready
  if (state.pdfBusy) e.preventDefault();
});

window.addEventListener("beforeunload", (e) => {
  if (!pdfLockActive()) return;
  e.preventDefault();
  e.returnValue = "PDF report is still generating or waiting to download. Leave this page?";
  return e.returnValue;
});

window.addEventListener("keydown", (e) => {
  if (!pdfLockActive()) return;
  const key = e.key;
  const refreshCombo =
    key === "F5" ||
    ((e.ctrlKey || e.metaKey) && (key === "r" || key === "R"));
  if (!refreshCombo) return;
  e.preventDefault();
  setPdfBusyDialog({
    title: state.pdfBusy ? "Report still generating" : "Report download pending",
    message: state.pdfBusy
      ? "Please wait — do not refresh while the PDF is being prepared."
      : "Download or close the report popup before refreshing the page.",
    spinning: state.pdfBusy,
    showDownload: state.pdfPending && !!state.pdfObjectUrl,
    showClose: !state.pdfBusy,
  });
});
$("btnRefreshTrips")?.addEventListener("click", () => refreshTrips().catch(console.error));
$("btnTvMode")?.addEventListener("click", () => setTvMode(!document.body.classList.contains("tv-mode")));
$("btnCopyTv")?.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(state.tvUrl || location.origin + "/?tv=1");
    $("btnCopyTv").textContent = "Copied";
    setTimeout(() => { $("btnCopyTv").textContent = "Copy TV link"; }, 1200);
  } catch (_) {
    prompt("Copy this TV link:", state.tvUrl);
  }
});
$("btnClearCodes")?.addEventListener("click", async () => {
  if (!confirm("Clear check-engine codes?\n\nThis does NOT repair the fault.")) return;
  if (state.mode === "serial") {
    const res = await api("/api/codes/clear", { method: "POST", body: JSON.stringify({ confirm: true }) });
    alert(res.message || "Done");
  } else if (state.mode === "ble" && state.ble.characteristic) {
    await bleSend("04", 2000);
    alert("Clear command sent over Bluetooth.");
  } else alert("Connect via BLE or Serial to clear codes.");
});
$("searchInput")?.addEventListener("input", (e) => filterSensors(e.target.value));
$("tripSearch")?.addEventListener("input", (e) => {
  const q = e.target.value.trim().toLowerCase();
  $("tripBody").querySelectorAll("tr").forEach((row) => {
    const hay = row.getAttribute("data-search") || row.textContent.toLowerCase();
    row.style.display = !q || hay.includes(q) ? "" : "none";
  });
});

function showHomePage({ smooth = false } = {}) {
  // Always land on the main dashboard (not connect/trips mid-page)
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
  document.querySelector('.nav-item[data-panel="dash"]')?.classList.add("active");
  if ($("pageSub") && !state.isTv) {
    $("pageSub").textContent = "Live OBD-II diagnostics";
  }
  const dash = $("panel-dash");
  if (dash) {
    dash.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  } else {
    window.scrollTo({ top: 0, left: 0, behavior: smooth ? "smooth" : "auto" });
  }
}

function normalizeHomeUrl() {
  if (state.isTv) {
    const clean = `${location.pathname || "/"}?tv=1`;
    if (`${location.pathname}${location.search}` !== clean) {
      history.replaceState({}, "", clean);
    }
    return;
  }
  // Host home: clean path, no leftover ?tv / hash / junk query
  const path = location.pathname || "/";
  const home = path === "/static/index.html" || path === "/index.html" ? "/" : path;
  if (location.search || location.hash || home !== path) {
    history.replaceState({}, "", home);
  }
}

document.querySelectorAll(".nav-item[data-panel]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const id = `panel-${btn.dataset.panel}`;
    const target = $(id) || $("panel-dash");
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
});

$("brandHome")?.addEventListener("click", () => {
  if (state.isTv) {
    setTvMode(false);
    return;
  }
  showHomePage({ smooth: true });
});
$("brandHome")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    $("brandHome").click();
  }
});

(async function init() {
  try {
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  } catch (_) {}

  // Normalize messy TV URLs (trailing spaces / tv=true) to a clean ?tv=1
  if (state.isTv) {
    document.body.classList.add("tv-mode");
    normalizeHomeUrl();
    $("tvBanner")?.classList.remove("hidden");
  } else {
    normalizeHomeUrl();
    applyUiMode("simulate", { silent: true });
    showHomePage({ smooth: false });
  }
  tickClock();
  setInterval(tickClock, 1000);
  const meta = await api("/api/meta");
  state.catalog = meta.cards || [];
  renderCardsMeta(state.catalog);
  if (state.isTv) {
    // Keep catalog only; do not wipe mid-mirror
    state.cards = [];
    state.history = {};
    state.liveKeys = new Set();
  }
  await setupCastBox(meta);
  window.addEventListener("resize", () => {
    drawMainChart();
    drawBarChart();
  });
  if (state.isTv) {
    setStatus(null, "TV mirror");
    if ($("pageSub")) $("pageSub").textContent = "TV mirror · live OBD feed";
    startTvMirror();
  } else {
    await refreshTrips();
    // Ensure the displayed TV link is exactly origin/?tv=1
    if ($("castUrl")) $("castUrl").textContent = buildLiveTvUrl(meta);
    if ($("btnOpenTv")) $("btnOpenTv").href = buildLiveTvUrl(meta);
    renderTvQr(buildLiveTvUrl(meta));
    state.tvUrl = buildLiveTvUrl(meta);
    // Beautiful live UI first — simulation runs until user connects real OBD
    await startSim();
    applyUiMode("simulate", { silent: true });
    showHomePage({ smooth: false });
  }
})().catch((e) => {
  setStatus("err", "Server not reachable");
  if (hint) hint.textContent = e.message;
  if (!state.isTv) showHomePage({ smooth: false });
});
