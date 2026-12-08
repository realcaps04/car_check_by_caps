const HISTORY = 40;
const params = new URLSearchParams(location.search);
const state = {
  mode: null, // ble | serial | simulate | tv
  tripId: null,
  cards: [],
  history: {},
  supported: new Set(),
  pollTimer: null,
  ble: { device: null, characteristic: null, buffer: "" },
  pendingResolve: null,
  isTv: params.get("tv") === "1",
  tvUrl: "",
};

const $ = (id) => document.getElementById(id);

const connStatus = $("connStatus");
const connLabel = $("connLabel");
const cardsEl = $("cards");
const hint = $("hint");

function setStatus(kind, label) {
  connStatus.classList.remove("live", "err");
  if (kind) connStatus.classList.add(kind);
  connLabel.textContent = label;
}

function sparkline(canvas, values, color) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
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

function renderCardsMeta(cards) {
  state.cards = cards;
  cardsEl.innerHTML = "";
  for (const c of cards) {
    state.history[c.key] = state.history[c.key] || [];
    const el = document.createElement("article");
    el.className = "card";
    el.dataset.key = c.key;
    el.style.setProperty("--card-color", c.color);
    el.innerHTML = `
      <div class="card-top"><span class="card-name">${c.name}</span><span class="card-pid">PID ${c.pid}</span></div>
      <div class="card-value" id="val-${c.key}">—<span class="card-unit">${c.unit}</span></div>
      <canvas id="chart-${c.key}"></canvas>
      <p class="card-normal">${c.normal}</p>
    `;
    cardsEl.appendChild(el);
  }
}

function updateReading(reading) {
  if (!reading) return;
  const supported = new Set(reading.supported || [...state.supported]);
  if (reading.supported) state.supported = supported;

  for (const c of state.cards) {
    const card = cardsEl.querySelector(`[data-key="${c.key}"]`);
    const live = reading[c.key] != null;
    card?.classList.toggle("active", live || (supported.has(c.key) && (state.mode || state.isTv)));
    if (!live) continue;
    const v = reading[c.key];
    const hist = state.history[c.key];
    hist.push(Number(v));
    if (hist.length > HISTORY) hist.shift();
    const valEl = $(`val-${c.key}`);
    if (valEl) {
      const decimals = c.key === "battery" || c.key === "maf" ? 2 : c.key === "rpm" ? 0 : 1;
      valEl.innerHTML = `${Number(v).toFixed(decimals)}<span class="card-unit">${c.unit}</span>`;
    }
    const canvas = $(`chart-${c.key}`);
    if (canvas) sparkline(canvas, hist, c.color);
  }
}

function renderFaults(faults) {
  const kinds = ["stored", "pending", "permanent"];
  let total = 0;
  for (const kind of kinds) {
    const list = faults?.[kind] || [];
    total += list.length;
    const ul = $(`fault${kind[0].toUpperCase()}${kind.slice(1)}`);
    if (!list.length) {
      ul.innerHTML = `<li class="muted">None</li>`;
      continue;
    }
    ul.innerHTML = list
      .map(
        (f) => `<li><code>${f.code}</code><span class="meaning">${f.meaning}</span></li>`
      )
      .join("");
  }
  const badge = $("faultBadge");
  badge.textContent = total ? `${total} code${total === 1 ? "" : "s"}` : "No codes";
  badge.classList.toggle("has", total > 0);
  const clearBtn = $("btnClearCodes");
  if (clearBtn) clearBtn.disabled = !state.mode || state.mode === "simulate" || state.isTv;
}

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || res.statusText);
  }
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
  const body = {
    car_label: $("carLabel")?.value.trim() || "My car",
    source,
  };
  const data = await api("/api/trips/start", { method: "POST", body: JSON.stringify(body) });
  state.tripId = data.trip_id;
  $("tripMeta").textContent = `Active trip #${state.tripId}`;
}

async function refreshTrips() {
  if (state.isTv) return;
  const trips = await api("/api/trips?limit=10");
  const body = $("tripBody");
  if (!trips.length) {
    body.innerHTML = `<tr><td colspan="5" class="muted">No trips yet</td></tr>`;
    return;
  }
  body.innerHTML = trips
    .map((t) => {
      let summary = "—";
      try {
        const s = JSON.parse(t.summary_json || "{}");
        if (s.samples) {
          summary = `${s.samples} samples · avg ${s.avg_speed ?? "—"} km/h · ${s.idle_note || ""}`;
        } else if (!t.ended_at) summary = "In progress";
      } catch (_) {}
      return `<tr>
        <td>${t.id}</td>
        <td>${(t.started_at || "").replace("T", " ").slice(0, 19)}</td>
        <td>${t.source || ""}</td>
        <td>${t.car_label || ""}</td>
        <td>${summary}</td>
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

async function disconnectAll() {
  stopPolling();
  if (state.tripId) {
    try {
      await api(`/api/trips/${state.tripId}/end`, { method: "POST" });
    } catch (_) {}
  }
  if (state.mode === "simulate") {
    try { await api("/api/simulate/stop", { method: "POST" }); } catch (_) {}
  }
  if (state.mode === "serial") {
    try { await api("/api/serial/disconnect", { method: "POST" }); } catch (_) {}
  }
  if (state.ble.device?.gatt?.connected) {
    state.ble.device.gatt.disconnect();
  }
  state.mode = null;
  state.tripId = null;
  state.ble = { device: null, characteristic: null, buffer: "" };
  if ($("btnDisconnect")) $("btnDisconnect").disabled = true;
  if ($("btnClearCodes")) $("btnClearCodes").disabled = true;
  setStatus(null, "Disconnected");
  $("tripMeta").textContent = "No active trip";
  await publishHostStatus({ connected: false, label: "Disconnected", reading: null });
  await refreshTrips();
}

function setTvMode(on) {
  state.isTv = on;
  document.body.classList.toggle("tv-mode", on);
  const url = new URL(location.href);
  if (on) url.searchParams.set("tv", "1");
  else url.searchParams.delete("tv");
  history.replaceState({}, "", url);
  if ($("btnTvMode")) $("btnTvMode").textContent = on ? "Exit TV mode" : "TV mode";
  if (on) {
    stopPolling();
    state.mode = "tv";
    setStatus(null, "TV mirror");
    startTvMirror();
  }
}

function startTvMirror() {
  stopPolling();
  state.pollTimer = setInterval(async () => {
    try {
      const live = await api("/api/live");
      const wait = $("tvWait");
      if (live.connected && live.reading) {
        setStatus("live", live.label || "Live from host");
        if (wait) wait.textContent = live.label || "Live";
        updateReading(live.reading);
        renderFaults(live.faults || {});
        $("tripMeta").textContent = live.trip_id ? `Mirroring trip #${live.trip_id}` : "Live mirror";
      } else {
        setStatus(null, "Waiting for host");
        if (wait) wait.textContent = "Waiting for Bluetooth host…";
      }
    } catch (e) {
      setStatus("err", "TV link lost");
    }
  }, 500);
}

async function setupCastBox(meta) {
  if (state.isTv) return;
  const tvUrls = meta.tv_urls || [];
  // Prefer non-localhost for TV QR
  const preferred =
    tvUrls.find((u) => !/127\.0\.0\.1|localhost/.test(u)) ||
    tvUrls[0] ||
    `${location.origin}/?tv=1`;
  state.tvUrl = preferred;
  if ($("castUrl")) $("castUrl").textContent = preferred;
  if ($("btnOpenTv")) $("btnOpenTv").href = preferred;
  if ($("castQr")) {
    $("castQr").src = `https://api.qrserver.com/v1/create-qr-code/?size=148x148&bgcolor=ffffff&color=0a0e12&data=${encodeURIComponent(preferred)}`;
  }
  if ($("footNet")) $("footNet").textContent = `TV · ${preferred.replace(/^https?:\/\//, "")}`;
}

/* ---------------- Simulation ---------------- */
async function startSim() {
  await disconnectAll();
  const data = await api("/api/simulate/start", { method: "POST" });
  state.mode = "simulate";
  state.tripId = data.trip_id;
  $("tripMeta").textContent = `Active trip #${state.tripId} (sim)`;
  $("btnDisconnect").disabled = false;
  setStatus("live", "Simulation");
  renderFaults(data.faults);
  hint.textContent = "Simulation running. Open the TV link on your TV to mirror these cards.";
  await publishHostStatus({ faults: data.faults });
  stopPolling();
  state.pollTimer = setInterval(async () => {
    try {
      const r = await api("/api/simulate/reading");
      updateReading(r.reading);
      renderFaults(r.faults);
    } catch (e) {
      setStatus("err", e.message);
    }
  }, 400);
}

/* ---------------- Serial / classic BT ---------------- */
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
  state.tripId = data.trip_id;
  state.supported = new Set(data.supported || []);
  $("tripMeta").textContent = `Active trip #${state.tripId} (serial)`;
  $("btnDisconnect").disabled = false;
  setStatus("live", `Serial ${port}`);
  renderFaults(data.faults || {});
  if (data.latest) updateReading(data.latest);
  hint.textContent = "Serial connected. TV on the same Wi‑Fi can open the TV link to watch live.";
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

/* ---------------- Web Bluetooth BLE ---------------- */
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
  if (ch.properties.writeWithoutResponse) {
    await ch.writeValueWithoutResponse(payload);
  } else {
    await ch.writeValue(payload);
  }
  return wait;
}

function parseMode01(response, pid) {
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
  switch (pid.toUpperCase()) {
    case "0C": return ((a * 256) + b) / 4;
    case "0D": return a;
    case "04": return (a * 100) / 255;
    case "05": return a - 40;
    case "11": return (a * 100) / 255;
    case "0F": return a - 40;
    case "10": return ((a * 256) + b) / 100;
    case "42": return ((a * 256) + b) / 1000;
    case "0B": return a;
    case "2F": return (a * 100) / 255;
    default: return null;
  }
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
  return `${letter}${((a & 0x30) >> 4).toString(16)}${(a & 0x0f).toString(16)}${((b & 0xf0) >> 4).toString(16)}${(b & 0x0f).toString(16)}`.toUpperCase();
}

function parseDtcs(response) {
  const clean = response.replace(/[\r\n>]/g, " ");
  const parts = clean.split(/\s+/).filter((p) => /^[0-9A-Fa-f]+$/.test(p));
  const codes = [];
  for (let i = 0; i < parts.length; i++) {
    const h = parts[i].toUpperCase();
    if (["43", "47", "4A"].includes(h)) {
      let j = i + 1;
      if (j < parts.length && parts[j].length <= 2) j += 1;
      while (j + 1 < parts.length) {
        const a = parseInt(parts[j], 16);
        const b = parseInt(parts[j + 1], 16);
        const code = decodeDtc(a, b);
        if (code) codes.push(code);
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
      try {
        services.push(await server.getPrimaryService(uuid));
      } catch (_) {}
    }
  }
  for (const service of services) {
    const chars = await service.getCharacteristics();
    for (const ch of chars) {
      const props = ch.properties;
      if ((props.write || props.writeWithoutResponse) && props.notify) return ch;
    }
    for (const ch of chars) {
      if (ch.properties.write || ch.properties.writeWithoutResponse) return ch;
    }
  }
  for (const service of services) {
    for (const uuid of ELM_CHAR_CANDIDATES) {
      try {
        return await service.getCharacteristic(uuid);
      } catch (_) {}
    }
  }
  throw new Error("No writable BLE characteristic found on scanner");
}

async function pickBleDevice() {
  // Prefer filters so the chooser is easier; fall back to all devices.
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
    return navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices,
    });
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
  hint.textContent = `Connecting to ${device.name || "OBD device"}…`;
  localStorage.setItem("carcheck_last_ble", device.name || "");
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

  for (const [cmd, wait] of [
    ["ATZ", 1500],
    ["ATE0", 300],
    ["ATL0", 200],
    ["ATS0", 200],
    ["ATH0", 200],
    ["ATSP0", 800],
  ]) {
    await bleSend(cmd, wait + 500);
    await sleep(wait);
  }

  const pidMeta = Object.fromEntries(state.cards.map((c) => [c.pid, c.key]));
  const supportedKeys = new Set();
  for (const supportPid of ["00", "20", "40"]) {
    const resp = await bleSend(`01${supportPid}`, 1500);
    const pids = parseSupport(resp, supportPid);
    if (!pids.length && supportPid !== "00") break;
    for (const p of pids) {
      if (pidMeta[p]) supportedKeys.add(pidMeta[p]);
    }
  }
  supportedKeys.add("battery");
  state.supported = supportedKeys;

  const stored = parseDtcs(await bleSend("03", 1500));
  const pending = parseDtcs(await bleSend("07", 1500));
  const permanent = parseDtcs(await bleSend("0A", 1500));
  const explained = await api("/api/faults", {
    method: "POST",
    body: JSON.stringify({ stored, pending, permanent }),
  });
  renderFaults(explained);

  await startTrip("ble");
  state.mode = "ble";
  $("btnDisconnect").disabled = false;
  setStatus("live", device.name || "BLE OBD");
  hint.textContent = `Connected (${supportedKeys.size} readings). Keep this tab open — open the TV link on your TV to analyze on the big screen.`;
  await publishHostStatus({ faults: explained, label: device.name || "BLE OBD" });

  const pidByKey = Object.fromEntries(state.cards.map((c) => [c.key, c.pid]));
  stopPolling();
  state.pollTimer = setInterval(async () => {
    if (!state.ble.characteristic) return;
    const reading = { supported: [...state.supported], source: "ble", ts: Date.now() / 1000 };
    try {
      for (const key of state.supported) {
        const pid = pidByKey[key];
        if (!pid) continue;
        if (key === "battery") {
          let val = parseMode01(await bleSend("0142", 900), "42");
          if (val == null) {
            const rv = await bleSend("ATRV", 900);
            const m = rv.match(/([\d.]+)/);
            if (m) val = parseFloat(m[1]);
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

/* ---------------- Wire UI ---------------- */
if ($("btnGuideGo")) {
  $("btnGuideGo").addEventListener("click", () => {
    $("bleGuide").close();
    connectBle().catch((e) => { setStatus("err", e.message); alert(e.message); });
  });
}
if ($("btnGuideCancel")) {
  $("btnGuideCancel").addEventListener("click", () => $("bleGuide").close());
}
if ($("btnSim")) {
  $("btnSim").addEventListener("click", () => startSim().catch((e) => { setStatus("err", e.message); alert(e.message); }));
}
if ($("btnBle")) {
  $("btnBle").addEventListener("click", openBleGuide);
}
if ($("btnSerial")) {
  $("btnSerial").addEventListener("click", async () => {
    $("serialBar").classList.toggle("hidden");
    try { await loadPorts(); } catch (e) { alert(e.message); }
  });
}
if ($("btnSerialGo")) {
  $("btnSerialGo").addEventListener("click", () => connectSerial().catch((e) => { setStatus("err", e.message); alert(e.message); }));
}
if ($("btnDisconnect")) {
  $("btnDisconnect").addEventListener("click", () => disconnectAll().catch(console.error));
}
if ($("btnRefreshTrips")) {
  $("btnRefreshTrips").addEventListener("click", () => refreshTrips().catch(console.error));
}
if ($("btnTvMode")) {
  $("btnTvMode").addEventListener("click", () => setTvMode(!document.body.classList.contains("tv-mode")));
}
if ($("btnCopyTv")) {
  $("btnCopyTv").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(state.tvUrl || location.origin + "/?tv=1");
      $("btnCopyTv").textContent = "Copied";
      setTimeout(() => { $("btnCopyTv").textContent = "Copy TV link"; }, 1200);
    } catch (_) {
      prompt("Copy this TV link:", state.tvUrl);
    }
  });
}
if ($("btnClearCodes")) {
  $("btnClearCodes").addEventListener("click", async () => {
    const ok = confirm(
      "Clear check-engine codes?\n\nThis does NOT repair the fault. Codes may return."
    );
    if (!ok) return;
    if (state.mode === "serial") {
      const res = await api("/api/codes/clear", {
        method: "POST",
        body: JSON.stringify({ confirm: true }),
      });
      alert(res.message || "Done");
    } else if (state.mode === "ble" && state.ble.characteristic) {
      await bleSend("04", 2000);
      alert("Clear command sent over Bluetooth.");
    } else {
      alert("Connect via BLE or Serial to clear codes.");
    }
  });
}

(async function init() {
  if (state.isTv) document.body.classList.add("tv-mode");
  const meta = await api("/api/meta");
  renderCardsMeta(meta.cards);
  await setupCastBox(meta);
  if (state.isTv) {
    setStatus(null, "TV mirror");
    startTvMirror();
  } else {
    await refreshTrips();
  }
})().catch((e) => {
  setStatus("err", "Server not reachable");
  if (hint) hint.textContent = e.message;
});
