// IS250 Scan: UI layer. Bluetooth + OBD parsing live in obd.js; code library in codes.js.
const $ = (id) => document.getElementById(id);
const NS = "http://www.w3.org/2000/svg";
const logLines = [];
function log(msg) {
  logLines.push(`${new Date().toLocaleTimeString()}  ${msg}`);
  if (logLines.length > 1000) logLines.splice(0, logLines.length - 1000);
  $("log").textContent = logLines.slice(-300).join("\n");
}
function setStatus(msg, err = false) {
  $("status").textContent = msg;
  $("status").className = "status" + (err ? " err" : "");
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

let elm = null;
let demo = false;
let knownDevice = null;
let lastResult = null;
let busy = false;
let scanInterrupted = false;

// ---------- Platform helpers ----------
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => (wakeLock = null));
    }
    if (!on && wakeLock && !liveOn) { await wakeLock.release(); wakeLock = null; }
  } catch { wakeLock = null; }
}
function buzz(p) { try { navigator.vibrate && navigator.vibrate(p); } catch {} }
async function exclusive(fn) {
  if (busy) return;
  busy = true; document.body.classList.add("busy");
  try { return await fn(); } finally { busy = false; document.body.classList.remove("busy"); }
}
function waitIdle() { return new Promise((r) => { const t = setInterval(() => { if (!busy) { clearInterval(t); r(); } }, 100); }); }

function friendlyError(e) {
  const msg = (e && e.message) || String(e);
  if (e && e.name === "NotFoundError") {
    if (/cancel/i.test(msg)) return "No adapter picked. Not in the list? Tap “Show all devices”.";
    if (/adapter|not available|unavailable/i.test(msg)) return "Bluetooth is off. Turn it on in Quick Settings and try again.";
    return "No adapter found. Check it's plugged in, the key is ON and Bluetooth is on.";
  }
  if (e && (e.name === "SecurityError" || e.name === "NotAllowedError")) return "Chrome can't use Bluetooth yet. Open Settings, Apps, Chrome, Permissions and allow Nearby devices.";
  if (e && e.name === "NetworkError") return "Lost the Bluetooth link. Move the phone closer and try again.";
  return msg;
}

// =====================================================================
// Tabs
// =====================================================================
function goTab(name) {
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === name)));
  document.querySelectorAll(".tab").forEach((s) => s.classList.toggle("active", s.id === "tab-" + name));
  if (name !== "live" && liveOn) stopLive();
  window.scrollTo(0, 0);
}
document.querySelectorAll(".tabs button").forEach((b) => (b.onclick = () => goTab(b.dataset.tab)));
document.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => goTab(b.dataset.go)));

// =====================================================================
// SVG helpers: the cluster-style dial and gauges
// =====================================================================
function el(tag, attrs, parent) {
  const n = document.createElementNS(NS, tag);
  for (const k in attrs) n.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(n);
  return n;
}
const polar = (cx, cy, r, deg) => [cx + r * Math.sin((deg * Math.PI) / 180), cy - r * Math.cos((deg * Math.PI) / 180)];
function arcPath(cx, cy, r, a0, a1) {
  const [x0, y0] = polar(cx, cy, r, a0), [x1, y1] = polar(cx, cy, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

// Hero dial: three zones like a fuel gauge, needle points at the smog verdict
const ZONES = [
  { from: -120, to: -42, color: "#FF5468", label: "Fail" },
  { from: -38, to: 38, color: "#FFC23D", label: "Not ready" },
  { from: 42, to: 120, color: "#3DDC97", label: "Ready" },
];
(function drawDial() {
  const g = $("dialArt");
  for (let a = -120; a <= 120; a += 6) {
    const major = a % 30 === 0;
    const [x0, y0] = polar(180, 180, major ? 128 : 133, a), [x1, y1] = polar(180, 180, 142, a);
    el("line", { x1: x0, y1: y0, x2: x1, y2: y1, stroke: major ? "#DDEBFF" : "#3A4F78", "stroke-width": major ? 2.5 : 1.5, "stroke-linecap": "round" }, g);
  }
  ZONES.forEach((z) => {
    el("path", { d: arcPath(180, 180, 152, z.from, z.to), stroke: z.color, "stroke-width": 7, fill: "none", "stroke-linecap": "round", opacity: 0.9 }, g);
    const mid = (z.from + z.to) / 2;
    const [x, y] = polar(180, 180, 106, mid);
    el("text", { x, y: y + 5, "text-anchor": "middle", class: "zone-label" }, g).textContent = z.label;
  });
})();

function setDial(level, value, sub) {
  const angle = { unknown: -120, fail: -82, warn: 0, almost: 60, pass: 84 }[level] ?? -120;
  $("dialNeedle").style.transform = `rotate(${angle}deg)`;
  $("dialValue").textContent = value;
  $("dialValue").style.color = { fail: "#FF5468", warn: "#FFC23D", almost: "#FFC23D", pass: "#3DDC97" }[level] || "";
  $("dialSub").textContent = sub;
}

// Small live gauges
function makeGauge(svgId, min, max, bands, majors) {
  const svg = $(svgId);
  const A = 110, toAngle = (v) => -A + ((Math.min(max, Math.max(min, v)) - min) / (max - min)) * 2 * A;
  el("path", { d: arcPath(100, 100, 84, -A, A), stroke: "#24365A", "stroke-width": 6, fill: "none", "stroke-linecap": "round" }, svg);
  bands.forEach(([a, b, c]) => el("path", { d: arcPath(100, 100, 84, toAngle(a), toAngle(b)), stroke: c, "stroke-width": 6, fill: "none" }, svg));
  majors.forEach((v) => {
    const a = toAngle(v), [x0, y0] = polar(100, 100, 70, a), [x1, y1] = polar(100, 100, 78, a), [tx, ty] = polar(100, 100, 58, a);
    el("line", { x1: x0, y1: y0, x2: x1, y2: y1, stroke: "#8EA3C4", "stroke-width": 2 }, svg);
    el("text", { x: tx, y: ty + 4, "text-anchor": "middle", fill: "#8EA3C4", "font-size": 12, "font-family": "Barlow Condensed, sans-serif", "font-weight": 600 }, svg).textContent = v >= 1000 ? v / 1000 : v;
  });
  const needle = el("g", { class: "gneedle", style: `transform: rotate(${-A}deg)` }, svg);
  el("line", { x1: 100, y1: 100, x2: 100, y2: 24, stroke: "#FF8A1F", "stroke-width": 3.5, "stroke-linecap": "round" }, needle);
  el("circle", { cx: 100, cy: 100, r: 7, fill: "#14203A", stroke: "#FF8A1F", "stroke-width": 2.5 }, svg);
  return (v) => { needle.style.transform = `rotate(${toAngle(v)}deg)`; };
}
const setRpm = makeGauge("gRpm", 0, 7000, [[6500, 7000, "#FF5468"]], [0, 2000, 4000, 6000]);
const setTemp = makeGauge("gTemp", 100, 260, [[185, 220, "#3DDC97"], [235, 260, "#FF5468"]], [100, 160, 220, 260]);

// Readiness ring: one segment per monitor
function drawRing(monitors) {
  const svg = $("ring"); svg.innerHTML = "";
  const n = monitors.length;
  if (!n) { el("circle", { cx: 70, cy: 70, r: 56, stroke: "#24365A", "stroke-width": 14, fill: "none" }, svg); return; }
  const gap = n > 1 ? 8 : 0, seg = 360 / n;
  monitors.forEach((m, i) => {
    const a0 = i * seg + gap / 2, a1 = (i + 1) * seg - gap / 2;
    el("path", { d: arcPath(70, 70, 56, a0, a1 === 360 ? 359.9 : a1), stroke: m.ready ? "#3DDC97" : "#FFC23D", "stroke-width": 14, fill: "none", "stroke-linecap": "butt" }, svg);
  });
  const ready = monitors.filter((m) => m.ready).length;
  el("text", { x: 70, y: 78, "text-anchor": "middle", fill: "#DDEBFF", "font-size": 28, "font-family": "Barlow Condensed, sans-serif", "font-weight": 700 }, svg).textContent = `${ready}/${n}`;
}
drawRing([]);

// =====================================================================
// Connection strip: phone → adapter → car, plus link-quality bars
// =====================================================================
const STAGES = {
  idle:     { w: ["", ""], n: ["", "", ""], t: "Not connected", s: "Bluetooth adapter not linked yet" },
  picking:  { w: ["busy", ""], n: ["on", "busy", ""], t: "Choose your adapter", s: "Pick it from Chrome's list" },
  linking:  { w: ["busy", ""], n: ["on", "busy", ""], t: "Connecting to adapter", s: "Opening the Bluetooth link" },
  adapter:  { w: ["on", "busy"], n: ["on", "on", "busy"], t: "Adapter connected", s: "Talking to the car" },
  car:      { w: ["on", "on"], n: ["on", "on", "on"], t: "Connected to car", s: "" },
  nocar:    { w: ["on", "bad"], n: ["on", "on", "bad"], t: "Car not answering", s: "Turn the key to ON" },
  lost:     { w: ["bad", ""], n: ["on", "bad", ""], t: "Connection lost", s: "Reconnecting…" },
  demo:     { w: ["", ""], n: ["", "", ""], t: "Demo mode", s: "Sample data, no adapter" },
};
let stage = "idle";
function setStage(key, sub) {
  stage = key;
  const st = STAGES[key];
  ["w1", "w2"].forEach((id, i) => $(id).setAttribute("class", "wire " + st.w[i]));
  ["n0", "n1", "n2"].forEach((id, i) => $(id).setAttribute("class", "node " + st.n[i]));
  $("stage").firstChild.textContent = st.t;
  $("stageSub").textContent = sub ?? st.s;
  if (key === "idle" || key === "demo" || key === "picking") setBars(null);
}
function setBars(q) {
  const b = q ? q.bars : 0;
  $("qBars").dataset.b = b; $("pillBars").dataset.b = b;
  $("pillBars").classList.toggle("hidden", !q || !q.n);
  if (!q || !q.n) { $("qWord").textContent = "—"; $("qSub").textContent = "Link quality"; return; }
  $("qWord").textContent = q.word;
  $("qSub").textContent = [q.ms != null ? `${q.ms} ms` : null, q.drops ? `${q.drops} dropped` : "no drops"].filter(Boolean).join(", ");
}
function carSub() {
  const n = elm && elm.caps ? elm.caps.ecus.length : 0;
  const s = elm && elm.caps ? elm.caps.pids.size : 0;
  return n ? `${n} module${n > 1 ? "s" : ""}, ${s} sensors` : "Ready to scan";
}

// =====================================================================
// Connection
// =====================================================================
function setConnected(on, name) {
  $("pill").className = "pill" + (on ? " on" : demo ? " demo" : "");
  $("connText").textContent = on ? name : demo ? "Demo" : "Not connected";
  $("connectBtn").classList.toggle("hidden", on);
  $("showAll").classList.toggle("hidden", on);
  $("connectedBtns").classList.toggle("hidden", !on && !demo);
  $("disconnectBtn").classList.toggle("hidden", demo && !on);
  $("liveIdle").classList.toggle("hidden", on || demo);
  if (!on && !demo) stopLive();
}
function updateConnectLabel() {
  $("connectBtn").textContent = knownDevice ? `Reconnect to ${knownDevice.name || "adapter"}` : "Connect to adapter";
}

function showSteps(n) {
  const ol = $("steps");
  ol.classList.toggle("hidden", n == null);
  if (n == null) return;
  [...ol.children].forEach((li, i) => { li.className = i + 1 < n ? "done" : i + 1 === n ? "now" : ""; });
}

async function connectFlow(showAll) {
  demo = false; $("demoNote").classList.add("hidden");
  await keepAwake(true);
  showSteps(1);
  try {
    elm = new ElmBle(log);
    elm.onDisconnect = onAdapterLost;
    elm.onLink = (q) => { if (stage !== "idle" && stage !== "demo") setBars(q); };
    let device = knownDevice && !showAll ? knownDevice : null, name;
    if (device) {
      setStage("linking");
      setStatus(`Reconnecting to ${device.name || "adapter"}…`);
      try { name = await elm.connect(device); }
      catch (e) { log("Remembered adapter didn't answer: " + e.message); knownDevice = null; updateConnectLabel(); device = null; }
    }
    if (!device) {
      setStage("picking");
      setStatus("Pick your adapter. It's usually called IOS-Vlink, Android-Vlink or V-LINK.");
      device = await elm.pickDevice(showAll);
      setStage("linking");
      $("adLabel").textContent = device.name || "Adapter";
      name = await elm.connect(device);
    }
    $("adLabel").textContent = name;
    $("connText").textContent = name;
    setStage("adapter");
    knownDevice = device; updateConnectLabel();
    setStatus("Talking to the car…");
    await elm.init();
    setStatus("Checking what your car supports…");
    await elm.discover();
    setStage("car", carSub());
    setConnected(true, name);
    log(`Ready (${elm.isCan ? "CAN" : "protocol " + elm.protocol})`);
    await doScan();
  } catch (e) {
    log("Error: " + (e.name || "") + " " + e.message);
    showSteps(null);
    setStage(e.code === "nocar" ? "nocar" : "idle");
    setStatus(friendlyError(e), true);
    buzz([80, 60, 80]);
    if (elm) elm.disconnect();
    setConnected(false);
  } finally { keepAwake(false); }
}

let reconnecting = false;
async function onAdapterLost(byUser) {
  setConnected(false);
  if (byUser || demo) return;
  log("Connection lost");
  setStage("lost");
  if (reconnecting) return;
  reconnecting = true;
  setStatus("Connection lost. Reconnecting…", true);
  buzz(200);
  try {
    await sleep(1000);
    await elm.reconnect();
    setConnected(true, elm.device.name || "adapter");
    setStage("car", carSub());
    setStatus("Reconnected.");
    log("Reconnected");
    if (scanInterrupted) { scanInterrupted = false; await waitIdle(); exclusive(doScan); }
  } catch (e) {
    log("Reconnect failed: " + e.message);
    setStage("lost", "Check the plug, then tap Reconnect");
    setStatus("Adapter disconnected. Check it's plugged in, then tap Reconnect.", true);
  } finally { reconnecting = false; }
}

$("connectBtn").onclick = () => exclusive(() => connectFlow(false));
$("showAll").onclick = () => exclusive(() => connectFlow(true));
$("scanBtn").onclick = () => exclusive(doScan);
$("disconnectBtn").onclick = () => { stopLive(); if (elm) elm.disconnect(); setConnected(false); setStage("idle"); setStatus("Disconnected."); };

(async () => {
  try {
    if (navigator.bluetooth && navigator.bluetooth.getDevices) {
      const devs = await navigator.bluetooth.getDevices();
      if (devs.length) { knownDevice = devs[0]; updateConnectLabel(); log(`Remembered adapter: ${knownDevice.name}`); }
    }
  } catch {}
})();

// =====================================================================
// Scan + render
// =====================================================================
async function doScan() {
  stopLive();
  setStatus("Scanning. This takes about 10 seconds.");
  showSteps(2);
  await keepAwake(true);
  try {
    const r = demo ? await demoScan() : await elm.scan((n) => showSteps(n === 1 ? 2 : n === 4 ? 4 : 3));
    lastResult = r;
    const level = render(r);
    saveHistory(r); renderHistory();
    buzz(level === "fail" ? [120, 80, 120] : level === "pass" ? 60 : [60, 60]);
    showSteps(null);
    setStatus(`Scanned at ${new Date(r.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`);
  } catch (e) {
    log("Scan error: " + e.message);
    showSteps(null);
    if (e.code === "disconnected") { scanInterrupted = true; return; }
    setStatus("Scan failed: " + friendlyError(e), true);
  } finally { keepAwake(false); }
}

function codeList(codes) {
  return [
    ...codes.stored.map((c) => ({ code: c, kind: "stored", tag: "Stored" })),
    ...codes.pending.filter((c) => !codes.stored.includes(c)).map((c) => ({ code: c, kind: "pending", tag: "Pending" })),
    ...codes.permanent.filter((c) => !codes.stored.includes(c) && !codes.pending.includes(c)).map((c) => ({ code: c, kind: "permanent", tag: "Permanent" })),
  ];
}
const KIND_NOTE = {
  stored: "This is what turned on the light.",
  pending: "Seen once, not confirmed yet. It turns into a stored code if it happens again.",
  permanent: "Clears itself once the car confirms the fix over a few drives.",
};

function render(r) {
  const { status, codes } = r;
  const v = smogVerdict(status, codes, r.drive);
  const list = codeList(codes);
  const mons = (status && status.monitors) || [];
  const ready = mons.filter((m) => m.ready).length;

  // Dial
  const dialLevel = v.level === "pass" ? "pass" : v.level === "fail" ? "fail" : /Almost|Likely|Permanent/.test(v.title) ? "almost" : "warn";
  const dialWord = { pass: "Ready", fail: "Fail", almost: "Almost", warn: "Not ready" }[dialLevel];
  setDial(dialLevel, dialWord, `${list.length ? list.length + " code" + (list.length > 1 ? "s" : "") : "No codes"}, ${ready} of ${mons.length} monitors ready`);
  $("verdictText").textContent = v.detail;

  // Readouts
  $("readouts").classList.remove("hidden");
  const ro = (id, n, cls) => { $(id).className = "readout " + (cls || ""); $(id).querySelector(".n").textContent = n; };
  ro("roMil", status && status.mil ? "On" : "Off", status && status.mil ? "fault" : "ok");
  ro("roCodes", String(list.length), codes.stored.length ? "fault" : list.length ? "watch" : "ok");
  ro("roMon", `${ready}/${mons.length}`, ready === mons.length ? "ok" : "watch");
  const vb = battState(r);
  ro("roBatt", r.voltage != null ? `${r.voltage} V` : "n/a", vb.cls);
  $("roBatt").querySelector(".l").textContent = r.voltage != null ? `Battery, ${vb.word}` : "Battery";

  // Badge
  $("codeBadge").textContent = list.length;
  $("codeBadge").classList.toggle("hidden", !list.length);

  // Codes tab
  $("codes").innerHTML = list.length
    ? list.map((x, i) => {
        const d = lookupCode(x.code);
        const diff = d.d ? DIFFICULTY[d.d].label : "Difficulty varies";
        return `<button class="code-item sev-${d.s}" data-i="${i}">
          <span class="bar"></span>
          <span class="code-id">${esc(x.code)}</span>
          <span><div class="code-t">${esc(d.t)}</div><div class="code-s"><span class="tag ${x.kind}">${x.tag}</span>${r.source && r.source[x.code] ? esc(ecuName(r.source[x.code])) + ", " : ""}${esc(diff)}</div></span>
          <span class="chev" aria-hidden="true">›</span>
        </button>`;
      }).join("")
    : `<div class="empty">No trouble codes stored. Nice.</div>`;
  document.querySelectorAll(".code-item").forEach((b) => (b.onclick = () => openSheet(list[+b.dataset.i], r)));
  $("clearBtn").classList.toggle("hidden", !list.length);

  // Smog tab
  drawRing(mons);
  $("ringV").textContent = dialWord;
  $("ringV").className = "ring-v " + (dialLevel === "pass" ? "ok-t" : dialLevel === "fail" ? "fault-t" : "watch-t");
  $("ringL").textContent = dialLevel === "fail" && ready === mons.length ? "All monitors are ready, but the check engine light is on, so it would still fail." : v.title;
  $("monitors").innerHTML = mons.length
    ? mons.map((m) => `<div class="row"><span>${esc(m.name)}</span><span class="v ${m.ready ? "ok-t" : "watch-t"}">${m.ready ? "Ready" : "Not ready"}</span></div>`).join("")
    : `<div class="empty">The car didn't report monitor status.</div>`;
  const dr = [];
  if (r.drive) {
    if (r.drive.warmups != null) dr.push(["Warm-ups", r.drive.warmups]);
    if (r.drive.miles != null) dr.push(["Miles driven", r.drive.miles]);
    if (r.drive.milMiles) dr.push(["Miles with the light on", r.drive.milMiles]);
  }
  $("drive").innerHTML = dr.length ? dr.map(([k, val]) => `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(val)}</span></div>`).join("") : `<div class="empty">Not reported by the car.</div>`;

  renderPlan(r);
  $("misfire").innerHTML = misfireHtml(r);
  $("tests").innerHTML = testsHtml(r);

  // Vehicle
  const vr = [];
  if (r.vin) vr.push(["VIN", r.vin]);
  if (r.voltage != null) vr.push(["Battery", `${r.voltage} V, ${vb.word}`]);
  if (r.rpm != null) vr.push(["Engine", r.rpm > 300 ? `Running, ${r.rpm} rpm` : "Off, key on"]);
  if (r.loop) vr.push(["Fuel control", r.loop]);
  if (r.ecus && r.ecus.length) vr.push(["Modules found", r.ecus.map(ecuName).join(", ")]);
  if (r.sensors) vr.push(["Sensors supported", r.sensors]);
  if (elm && elm.protocol && !demo) vr.push(["Protocol", elm.isCan ? "CAN 11-bit, 500 kbps" : `OBD protocol ${elm.protocol}`]);
  $("vehicleWrap").classList.toggle("hidden", !vr.length);
  $("vehicle").innerHTML = vr.map(([k, val]) => `<div class="row"><span class="k">${esc(k)}</span><span class="v">${esc(val)}</span></div>`).join("");
  return v.level;
}

const ECU_NAMES = { "7E8": "Engine computer", "7E9": "Transmission computer", "7EA": "Hybrid system", "7EB": "Module 7EB" };
function ecuName(h) { return ECU_NAMES[h] || "Module " + h; }

const TEST_UNITS = { 0x24: "counts" };
function testsHtml(r) {
  const tests = (r.tests || []).filter((t) => !/^A[1-7]$/.test(t.mid));
  if (!tests.length) return `<div class="empty">This car didn't report self-test results.</div>`;
  // Group by monitor, show the worst (smallest margin) test of each
  const by = {};
  tests.forEach((t) => { if (!by[t.mid] || (t.margin ?? 100) < (by[t.mid].margin ?? 100)) by[t.mid] = t; });
  return Object.values(by).map((t) => {
    const name = MID_NAMES[t.mid] || "Monitor " + t.mid;
    const m = t.margin == null ? null : Math.max(0, Math.min(100, t.margin));
    const color = !t.pass ? "var(--fault)" : m != null && m < 15 ? "var(--watch)" : "var(--ok)";
    const word = !t.pass ? "Fail" : m != null && m < 15 ? "Close" : "Pass";
    return `<div class="marg"><span>${esc(name)}</span><span class="v" style="color:${color}">${word}</span>
      <div class="mb" title="Distance from the limit"><i style="width:${t.pass ? Math.max(4, (m ?? 50) * 2) : 100}%;background:${color}"></i></div></div>`;
  }).join("") + `<p class="hint" style="margin:6px 0 10px">Bars show how far each result sits from its failure limit. A short amber bar means that part is close to setting a code.</p>`;
}
function misfireHtml(r) {
  const m = r.misfire || [];
  if (!m.length) return `<div class="empty">This car didn't report per-cylinder misfire counters.</div>`;
  const peak = Math.max(10, ...m.map((c) => Math.max(c.current || 0, c.average || 0)));
  const worst = m.reduce((a, c) => ((c.current || 0) > (a.current || 0) ? c : a), m[0]);
  const bars = m.map((c) => {
    const v = c.current ?? c.average ?? 0;
    const cls = v >= 10 ? "hot" : v > 0 ? "warm" : "cool";
    return `<div><b>${v}</b><span class="col ${cls}" style="height:${Math.max(4, (v / peak) * 90)}px"></span><small>Cyl ${c.cyl}</small></div>`;
  }).join("");
  const note = (worst.current || 0) > 0
    ? `Cylinder ${worst.cyl} has the most misfires this drive (${worst.current}${worst.average != null ? `, ${worst.average} on average over the last 10 drives` : ""}). Swap its ignition coil with a neighbor and see if the misfires follow the coil.`
    : "No misfires counted on this drive.";
  return `<div class="mis">${bars}</div><p class="hint" style="margin:10px 0 12px">${esc(note)} Cylinders 1, 3, 5 are on the passenger side, 2, 4, 6 on the driver side.</p>`;
}

// ---------- Smog checklist + repair plan ----------
const PKEY = "is250.plan.v1";
function loadPlanTicks() { try { return JSON.parse(localStorage.getItem(PKEY)) || {}; } catch { return {}; } }
function savePlanTicks(t) { try { localStorage.setItem(PKEY, JSON.stringify(t)); } catch {} }
const EXT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
let lastPlan = null;
function renderPlan(r) {
  const plan = buildSmogPlan(r);
  lastPlan = plan;
  const icon = { pass: "✓", fail: "✕", warn: "!", manual: "" };
  $("smogChecks").innerHTML = plan.checks.map((c) => `<div class="chk ${c.state}"><span class="ic" aria-label="${c.state}">${icon[c.state]}</span>
    <span class="t">${esc(c.label)}${c.state === "manual" ? ' <span style="color:var(--dim);font-weight:400">(check yourself)</span>' : ""}</span><span class="d">${esc(c.detail || "")}</span></div>`).join("");
  $("planWrap").classList.remove("hidden");
  drawPlanSteps();
}
function drawPlanSteps() {
  const plan = lastPlan; if (!plan) return;
  const ticks = loadPlanTicks();
  const open = new Set([...document.querySelectorAll(".step.open")].map((x) => x.dataset.id));
  const total = plan.steps.length, done = plan.steps.filter((s) => ticks[s.id]).length;
  const repairs = plan.steps.filter((s) => s.phase !== "Verify and test").length;
  $("planBanner").className = "plan-banner " + (plan.ready ? "ready" : "todo");
  $("planBanner").innerHTML = plan.ready
    ? `<b>Ready for smog</b>Everything the station checks by computer passes. Run through the prep step before you go.`
    : `<b>${repairs} step${repairs === 1 ? "" : "s"} to smog ready</b>Work down the list in order. Each step explains what's wrong, how to fix it, and links to repair guides. ${done} of ${total} checked off.
       <div class="progress"><i style="width:${total ? (done / total) * 100 : 0}%"></i></div>`;
  let html = "", phase = "";
  for (const s of plan.steps) {
    if (s.phase !== phase) { phase = s.phase; html += `<div class="phase">${esc(phase)}</div>`; }
    const meta = [s.codes ? s.codes.map((c) => c.kind === "pending" ? "pending" : "stored").filter((v, i, a) => a.indexOf(v) === i).join(" + ") + " code" + (s.codes.length > 1 ? "s" : "") : null,
      s.advisory ? "No code yet" : null,
      s.difficulty ? DIFFICULTY[s.difficulty].label : null, s.time].filter(Boolean).join(", ");
    html += `<div class="step${ticks[s.id] ? " done" : ""}${open.has(s.id) ? " open" : ""}" data-id="${esc(s.id)}">
      <div class="step-head">
        <input type="checkbox" aria-label="Mark step ${s.n} done" ${ticks[s.id] ? "checked" : ""}>
        <button class="step-tap" aria-expanded="${open.has(s.id)}"><div class="step-n">Step ${s.n}</div><div class="step-t">${esc(s.title)}</div>${meta ? `<div class="step-m">${esc(meta)}</div>` : ""}</button>
        <button class="chev" aria-hidden="true" tabindex="-1">›</button>
      </div>
      <div class="step-body">
        <p>${esc(s.why)}</p>
        ${s.how && s.how.length ? `<ol>${s.how.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>` : ""}
        ${s.note ? `<div class="note">${esc(s.note)}</div>` : ""}
        ${s.links && s.links.length ? `<div class="links">${s.links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}${EXT}</a>`).join("")}</div>` : ""}
      </div>
    </div>`;
  }
  $("plan").innerHTML = html;
  document.querySelectorAll(".step").forEach((el) => {
    const toggle = () => { el.classList.toggle("open"); el.querySelector(".step-tap").setAttribute("aria-expanded", el.classList.contains("open")); };
    el.querySelector(".step-tap").onclick = toggle;
    el.querySelector(".chev").onclick = toggle;
    el.querySelector("input").onchange = (e) => {
      const t = loadPlanTicks();
      if (e.target.checked) t[el.dataset.id] = true; else delete t[el.dataset.id];
      savePlanTicks(t); drawPlanSteps();
    };
  });
}
$("resetPlan").onclick = () => { savePlanTicks({}); drawPlanSteps(); };

function battState(r) {
  if (r.voltage == null) return { word: "", cls: "" };
  const running = r.rpm > 300, v = r.voltage;
  if (running) return v < 13.2 ? { word: "low charging", cls: "fault" } : v > 14.9 ? { word: "overcharging", cls: "fault" } : { word: "charging OK", cls: "ok" };
  return v < 12.2 ? { word: "weak", cls: "fault" } : v < 12.4 ? { word: "a bit low", cls: "watch" } : { word: "good", cls: "ok" };
}

// ---------- Code detail sheet ----------
const CKEY = "is250.checks.v1";
function loadChecks() { try { return JSON.parse(localStorage.getItem(CKEY)) || {}; } catch { return {}; } }
function saveChecks(c) { try { localStorage.setItem(CKEY, JSON.stringify(c)); } catch {} }

function openSheet(item, r) {
  const d = lookupCode(item.code);
  const diff = d.d ? DIFFICULTY[d.d] : null;
  const steps = [...(d.f || []), ...(d.c || []).map((c) => `Rule out: ${c}`)];
  const checks = loadChecks()[item.code] || [];
  const freeze = item.kind === "stored" && r.freeze && r.codes.stored[0] === item.code ? r.freeze : null;
  const q = encodeURIComponent(`2007 Lexus IS250 ${item.code}`);
  $("sheet").innerHTML = `
    <div class="grab"></div>
    <div class="sheet-head">
      <div><div class="code-id">${esc(item.code)}</div><span class="tag ${item.kind}">${item.tag}</span></div>
      <button class="close" id="sheetClose" aria-label="Close">✕</button>
    </div>
    <div class="title" id="sheetTitle">${esc(d.t)}</div>
    <p>${esc(d.m)}</p>
    <p style="color:var(--dim);font-size:14px">${esc(KIND_NOTE[item.kind])}</p>
    ${diff ? `<div class="diff"><span class="meter l${d.d === "easy" ? 1 : d.d === "moderate" ? 2 : 3}"><span></span><span></span><span></span></span><b>${esc(diff.label)}</b><span>${esc(diff.detail)}</span></div>` : ""}
    ${steps.length ? `<h3>Diagnose in this order</h3>
      <ul class="checklist">${steps.map((s, i) => `<li><label><input type="checkbox" data-i="${i}" ${checks.includes(i) ? "checked" : ""}><span>${esc(s)}</span></label></li>`).join("")}</ul>` : ""}
    ${d.n ? `<div class="note">${esc(d.n)}</div>` : ""}
    ${freeze ? freezeHtml(freeze) : ""}
    <a class="lookup" href="https://www.google.com/search?q=${q}" target="_blank" rel="noopener">Search this code for your car</a>`;
  $("sheet").querySelectorAll(".checklist input").forEach((cb) => (cb.onchange = () => {
    const all = loadChecks();
    all[item.code] = [...$("sheet").querySelectorAll(".checklist input")].filter((x) => x.checked).map((x) => +x.dataset.i);
    saveChecks(all);
  }));
  $("sheetClose").onclick = closeSheet;
  $("sheet").classList.add("open"); $("scrim").classList.add("open");
  $("sheet").scrollTop = 0;
  $("sheetClose").focus();
}
function closeSheet() { $("sheet").classList.remove("open"); $("scrim").classList.remove("open"); }
$("scrim").onclick = closeSheet;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });

function fmt(pid, v) { const p = PIDS[pid]; return `${v}${p.unit ? (p.unit === "%" || p.unit.startsWith("°") ? "" : " ") + p.unit : ""}`; }
function freezeHtml(f) {
  const hint = trimHint(f);
  return `<h3>When the light came on</h3><div class="panel">${Object.entries(f).map(([p, v]) => `<div class="row"><span class="k">${esc(PIDS[p].label)}</span><span class="v">${esc(fmt(p, v))}</span></div>`).join("")}</div>${hint ? `<div class="note">${esc(hint)}</div>` : ""}`;
}
function trimHint(d) {
  const has1 = d["06"] != null || d["07"] != null, has2 = d["08"] != null || d["09"] != null;
  if (!has1 && !has2) return "";
  const b1 = (d["06"] ?? 0) + (d["07"] ?? 0), b2 = (d["08"] ?? 0) + (d["09"] ?? 0);
  const lean = (has1 && b1 > 10) || (has2 && b2 > 10), rich = (has1 && b1 < -10) || (has2 && b2 < -10);
  const both = has1 && has2 && ((b1 > 10 && b2 > 10) || (b1 < -10 && b2 < -10));
  if (lean) return `Fuel trims are high (+${Math.round(Math.max(b1, b2))}%), so the computer is adding fuel to make up for extra air. ${both ? "Both banks are high, which points at shared parts: the MAF sensor, fuel pressure or a large vacuum leak." : "Only one bank is high, so look for a leak on that side."}`;
  if (rich) return `Fuel trims are low (${Math.round(Math.min(b1, b2))}%), so the computer is pulling fuel. Think leaking injector, dirty MAF or a stuck-open purge valve.`;
  return "Fuel trims look normal, within ±10%.";
}

// =====================================================================
// Live data
// =====================================================================
let liveTimer = null, liveOn = false;
const liveStamps = [];
let recording = false, recRows = [];
const sparkData = [];
const TRIMS = [["06", "Short B1"], ["07", "Long B1"], ["08", "Short B2"], ["09", "Long B2"]];
$("trimRows").innerHTML = TRIMS.map(([p, k]) => `<div class="trim"><span class="k">${k}</span><div class="tbar"><i id="tb${p}"></i></div><span class="v" id="tv${p}">—</span></div>`).join("");

function stopLive() {
  liveOn = false; clearTimeout(liveTimer);
  if (recording) toggleRec();
  $("liveBtn").textContent = "Start live data";
  keepAwake(false);
}
function setTrim(p, v) {
  const i = $("tb" + p), t = $("tv" + p);
  if (v == null) { t.textContent = "—"; i.style.width = "0"; return; }
  const pos = Math.max(0, Math.min(100, 50 + v * 2));
  i.style.left = Math.min(50, pos) + "%"; i.style.width = Math.abs(pos - 50) + "%";
  i.classList.toggle("hot", Math.abs(v) > 10);
  t.textContent = (v > 0 ? "+" : "") + v + "%";
}
function drawSpark() {
  const c = $("spark"), x = c.getContext("2d"), W = c.width, H = c.height;
  x.clearRect(0, 0, W, H);
  const y = (v) => H / 2 - (Math.max(-30, Math.min(30, v)) / 30) * (H / 2 - 6);
  x.fillStyle = "rgba(61,220,151,.10)"; x.fillRect(0, y(10), W, y(-10) - y(10));
  x.strokeStyle = "#24365A"; x.lineWidth = 2; x.beginPath(); x.moveTo(0, H / 2); x.lineTo(W, H / 2); x.stroke();
  const line = (key, color) => {
    const pts = sparkData.map((d, i) => [W - (sparkData.length - 1 - i) * (W / 119), d[key]]).filter((p) => p[1] != null);
    if (pts.length < 2) return;
    x.strokeStyle = color; x.lineWidth = 3.5; x.lineJoin = "round"; x.beginPath();
    pts.forEach(([px, v], i) => (i ? x.lineTo(px, y(v)) : x.moveTo(px, y(v))));
    x.stroke();
  };
  line("b1", "#DDEBFF"); line("b2", "#FF8A1F");
}
async function liveLoop() {
  if (!liveOn) return;
  try {
    const d = demo ? demoLive() : await elm.live();
    if (!liveOn) return;
    if (d["0C"] != null) { setRpm(d["0C"]); $("gRpmV").textContent = d["0C"].toLocaleString(); }
    if (d["05"] != null) { setTemp(d["05"]); $("gTempV").textContent = d["05"]; }
    TRIMS.forEach(([p]) => setTrim(p, d[p]));
    $("lSpeed").textContent = d["0D"] ?? "—"; $("lMaf").textContent = d["10"] ?? "—"; $("lIat").textContent = d["0F"] ?? "—";
    const sum = (a, b) => (d[a] == null && d[b] == null ? null : (d[a] ?? 0) + (d[b] ?? 0));
    sparkData.push({ b1: sum("06", "07"), b2: sum("08", "09") });
    if (sparkData.length > 120) sparkData.shift();
    drawSpark();
    $("liveHint").textContent = trimHint(d);
    const main = new Set(["0C", "05", "0D", "06", "07", "08", "09", "10", "0F"]);
    const extra = Object.keys(d).filter((p) => !main.has(p) && PIDS[p]);
    $("allSensors").innerHTML = extra.map((p) => `<div><b>${esc(fmt(p, d[p]))}</b><span>${esc(PIDS[p].label)}</span></div>`).join("");
    const now = performance.now();
    liveStamps.push(now); while (liveStamps.length && now - liveStamps[0] > 5000) liveStamps.shift();
    const hz = liveStamps.length > 1 ? (liveStamps.length - 1) / ((now - liveStamps[0]) / 1000) : 0;
    $("rate").textContent = `${Object.keys(d).length} sensors, ${hz.toFixed(1)} updates per second${!demo && elm && elm.multiPid ? ", batched" : ""}`;
    if (recording) recRows.push({ t: Date.now(), ...d });
  } catch (e) {
    log("Live data error: " + e.message);
    if (e.code === "disconnected") return stopLive();
  }
  if (liveOn) liveTimer = setTimeout(liveLoop, demo ? 500 : 50);
}
$("liveBtn").onclick = () => {
  if (liveOn) return stopLive();
  if (busy) return;
  if (!demo && !(elm && elm.connected)) { goTab("overview"); setStatus("Connect to the adapter first.", true); return; }
  liveOn = true; sparkData.length = 0;
  $("liveBtn").textContent = "Stop live data";
  $("liveCard").classList.remove("hidden");
  keepAwake(true);
  liveLoop();
};
document.addEventListener("visibilitychange", () => { if (document.hidden) stopLive(); });

function toggleRec() {
  recording = !recording;
  if (recording) { recRows = []; $("recBtn").innerHTML = '<span class="rec"></span>Stop recording'; $("exportBtn").disabled = true; }
  else { $("recBtn").textContent = recRows.length ? `Record again (${recRows.length} rows saved)` : "Record session"; $("exportBtn").disabled = !recRows.length; }
}
$("recBtn").onclick = () => { if (!liveOn && !recording) return; toggleRec(); };
$("exportBtn").onclick = async () => {
  if (!recRows.length) return;
  const order = ["0C", "05", "0D", "06", "07", "08", "09", "10", "0F", "11", "0E", "04", "14", "15", "18", "19", "34", "38", "44", "3C", "3E", "2E", "2F", "45", "49", "4C", "46", "33", "1F", "42"];
  const seen = new Set(recRows.flatMap((r) => Object.keys(r)));
  const cols = [...order.filter((p) => seen.has(p)), ...[...seen].filter((k) => k !== "t" && !order.includes(k))];
  const head = ["time", ...cols.map((p) => `${PIDS[p].label} (${PIDS[p].unit || ""})`)];
  const lines = [head, ...recRows.map((r) => [new Date(r.t).toISOString(), ...cols.map((p) => r[p] ?? "")])];
  const csv = lines.map((row) => row.map((v) => /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v).join(",")).join("\n");
  const name = `IS250 live data ${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.csv`;
  const file = new File([csv], name, { type: "text/csv" });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: "IS250 live data" }); return; }
  } catch (e) { if (e.name === "AbortError") return; }
  const a = document.createElement("a"); a.href = URL.createObjectURL(file); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  setStatus("CSV saved to Downloads.");
};

// =====================================================================
// Clear, share, history
// =====================================================================
$("clearBtn").onclick = () => exclusive(async () => {
  const ok = confirm("Clear codes?\n\nOnly do this after the problem is fixed.\n\nClearing resets every smog readiness monitor, so you'll need about a week of normal driving before you can pass smog. If the problem isn't fixed, the light comes back.\n\nEngine off, key on.");
  if (!ok) return;
  if (demo) { setStatus("Demo: codes would be cleared."); return; }
  try {
    setStatus("Clearing codes…");
    if (!(await elm.clear())) { setStatus("The car didn't confirm. Turn the engine off, leave the key on and try again.", true); return; }
    log("Codes cleared");
    await doScan();
    setStatus("Codes cleared. Monitors are reset, so drive normally for about a week before smog.");
  } catch (e) { setStatus(friendlyError(e), true); }
});

function reportText(r) {
  const v = smogVerdict(r.status, r.codes, r.drive);
  const L = [`2007 Lexus IS250 scan, ${new Date(r.at).toLocaleString()}`];
  if (r.vin) L.push(`VIN: ${r.vin}`);
  L.push(`Smog: ${v.title}`, `Check engine light: ${r.status && r.status.mil ? "on" : "off"}`);
  const list = codeList(r.codes);
  L.push(list.length ? "Codes:\n" + list.map((x) => `  ${x.code} (${x.tag.toLowerCase()}${r.source && r.source[x.code] ? ", " + ecuName(r.source[x.code]).toLowerCase() : ""}): ${lookupCode(x.code).t}`).join("\n") : "Codes: none");
  if (r.status) { const nr = r.status.monitors.filter((m) => !m.ready).map((m) => m.name); L.push(`Monitors not ready: ${nr.length ? nr.join(", ") : "none"}`); }
  if (r.freeze) L.push("Freeze frame: " + Object.entries(r.freeze).map(([p, val]) => `${PIDS[p].label} ${fmt(p, val)}`).join(", "));
  if (r.misfire && r.misfire.length) L.push("Misfires this drive: " + r.misfire.map((c) => `cyl ${c.cyl} ${c.current ?? "?"}`).join(", "));
  if (r.tests && r.tests.length) { const bad = r.tests.filter((t) => !t.pass); L.push(`Self-tests: ${r.tests.length} results, ${bad.length ? bad.length + " failing (" + bad.map((t) => MID_NAMES[t.mid] || t.mid).join(", ") + ")" : "all passing"}`); }
  if (r.voltage != null) L.push(`Battery: ${r.voltage} V`);
  if (r.drive && r.drive.miles != null) L.push(`Since codes cleared: ${r.drive.warmups ?? "?"} warm-ups, ${r.drive.miles} mi`);
  return L.join("\n");
}
$("shareBtn").onclick = async () => {
  if (!lastResult) return;
  const text = reportText(lastResult);
  try {
    if (navigator.share) await navigator.share({ title: "IS250 scan report", text });
    else { await navigator.clipboard.writeText(text); setStatus("Report copied. Paste it into a text or email."); }
  } catch (e) {
    if (e.name !== "AbortError") { try { await navigator.clipboard.writeText(text); setStatus("Report copied."); } catch { setStatus("Couldn't share the report.", true); } }
  }
};

const HKEY = "is250.history.v1";
function loadHistory() { try { return JSON.parse(localStorage.getItem(HKEY)) || []; } catch { return []; } }
function saveHistory(r) {
  if (demo) return;
  try {
    const h = loadHistory();
    h.unshift({ at: r.at, mil: !!(r.status && r.status.mil), codes: [...r.codes.stored, ...r.codes.pending.map((c) => c + " (pending)")],
      notReady: r.status ? r.status.monitors.filter((m) => !m.ready).length : null, miles: r.drive ? r.drive.miles : null });
    localStorage.setItem(HKEY, JSON.stringify(h.slice(0, 50)));
  } catch {}
}
function renderHistory() {
  const h = loadHistory();
  $("historyEmpty").classList.toggle("hidden", !!h.length);
  $("clearHistory").classList.toggle("hidden", !h.length);
  $("history").innerHTML = h.map((x) => {
    const c = x.mil ? "var(--fault)" : x.notReady ? "var(--watch)" : "var(--ok)";
    const when = new Date(x.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const parts = [x.mil ? "Light on" : "Light off", x.codes.length ? x.codes.join(", ") : "no codes", x.notReady == null ? "" : x.notReady ? `${x.notReady} monitors not ready` : "all monitors ready"].filter(Boolean);
    return `<li style="--c:${c}"><div class="when">${esc(when)}</div><div class="what">${esc(parts.join(". "))}</div></li>`;
  }).join("");
}
$("clearHistory").onclick = () => { try { localStorage.removeItem(HKEY); } catch {} renderHistory(); };

// =====================================================================
// Demo
// =====================================================================
$("demoBtn").onclick = () => exclusive(async () => {
  demo = true;
  $("demoNote").classList.remove("hidden");
  setConnected(false);
  setStage("demo");
  await doScan();
});
async function demoScan() {
  for (const n of [2, 3, 4]) { showSteps(n); await sleep(250); }
  const tests = parseMode06("46A40B2400070000FFFFA40C2400120000FFFF\r46A20B2400000000FFFFA20C2400000000FFFF\r46A30B2400000000FFFFA30C2400010000FFFF\r46A50B2400000000FFFFA50C2400000000FFFF\r46A60B2400000000FFFFA60C2400030000FFFF\r46A70B2400000000FFFFA70C2400000000FFFF\r46218001005000000100\r4622800100E000000100\r4601010A01F400000384\r463B8301000A00000064");
  return {
    at: Date.now(), vin: "JTHBK262X72000000", voltage: 12.5, rpm: 0,
    status: { mil: true, dtcCount: 1, monitors: [
      { name: "Misfire", ready: true }, { name: "Fuel system", ready: true }, { name: "Components", ready: true },
      { name: "Catalytic converter", ready: false }, { name: "Fuel vapor (EVAP)", ready: false },
      { name: "Oxygen sensors", ready: true }, { name: "Oxygen sensor heaters", ready: true } ] },
    codes: { stored: ["P0171"], pending: ["P0174"], permanent: [] },
    drive: { warmups: 14, miles: 96, milMiles: 41 },
    freeze: { "05": 189, "0C": 812, "0D": 0, "04": 24, "06": 6.3, "07": 14.1, "08": 4.7, "09": 12.5 },
    tests, misfire: misfireCounts(tests), loop: "Closed loop", ecus: ["7E8", "7E9"], source: { P0171: "7E8", P0174: "7E8" }, sensors: 31,
  };
}
let demoT = 0;
function demoLive() {
  demoT++;
  const j = () => Math.round((Math.random() - 0.5) * 40) / 10;
  return { "0C": 720 + Math.round(Math.sin(demoT / 3) * 25), "05": 192, "0D": 0, "06": Math.round((5 + j()) * 10) / 10, "07": 14.1, "08": Math.round((4 + j()) * 10) / 10, "09": 12.5, "10": 3.1, "0F": 78,
    "11": 16, "0E": 6, "04": 24, "15": Math.round((0.6 + Math.random() * 0.15) * 1000) / 1000, "19": 0.71, "34": 1.0, "44": 1.0, "3C": 1052, "2F": 55, "42": 14.0 };
}

// =====================================================================
// Startup
// =====================================================================
$("copyLog").onclick = async () => {
  try { await navigator.clipboard.writeText(logLines.join("\n")); setStatus("Log copied. Paste it to Claude."); }
  catch { setStatus("Couldn't copy. Long-press the log text instead.", true); }
};
if (!navigator.bluetooth) setStatus("This browser can't use Bluetooth. Open this page in Chrome. You can still try the demo.", true);
renderHistory();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch((e) => log("Offline mode unavailable: " + e.message));
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; $("installBtn").classList.remove("hidden"); });
$("installBtn").onclick = async () => { if (!installPrompt) return; installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; $("installBtn").classList.add("hidden"); };
window.addEventListener("appinstalled", () => $("installBtn").classList.add("hidden"));
window.addEventListener("error", (e) => log("App error: " + e.message));
window.addEventListener("unhandledrejection", (e) => log("App error: " + (e.reason && e.reason.message)));
