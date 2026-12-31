const $ = (id) => document.getElementById(id);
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
let knownDevice = null; // adapter Chrome remembers from last time
let lastResult = null;
let busy = false;
let scanInterrupted = false;

// ---------- Small platform helpers ----------
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && "wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => (wakeLock = null));
    }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { wakeLock = null; }
}
function buzz(pattern) { try { navigator.vibrate && navigator.vibrate(pattern); } catch {} }

// Only one Bluetooth operation at a time; buttons lock while it runs.
async function exclusive(fn) {
  if (busy) return;
  busy = true;
  document.body.classList.add("busy");
  try { return await fn(); }
  finally { busy = false; document.body.classList.remove("busy"); }
}

function friendlyError(e) {
  const msg = (e && e.message) || String(e);
  if (e && e.name === "NotFoundError") {
    if (/cancel/i.test(msg)) return "No adapter picked. Not in the list? Tap “Show all devices”.";
    if (/adapter|not available|unavailable/i.test(msg)) return "Bluetooth is off. Turn it on in Quick Settings and try again.";
    return "No adapter found. Make sure it's plugged in, the key is ON, and Bluetooth is on.";
  }
  if (e && (e.name === "SecurityError" || e.name === "NotAllowedError")) {
    return "Chrome isn't allowed to use Bluetooth. Go to Settings → Apps → Chrome → Permissions and allow “Nearby devices” (and Location if asked).";
  }
  if (e && e.name === "NetworkError") return "Lost the Bluetooth link. Move the phone closer and try again.";
  return msg;
}

function waitIdle() {
  return new Promise((r) => { const t = setInterval(() => { if (!busy) { clearInterval(t); r(); } }, 100); });
}

// ---------- Connection ----------
function setConnected(on, name) {
  $("dot").className = "dot" + (on ? " on" : "");
  $("connText").textContent = on ? name : "Not connected";
  $("connectBtn").classList.toggle("hidden", on);
  $("showAll").classList.toggle("hidden", on);
  $("connectedBtns").classList.toggle("hidden", !on);
  if (!on) stopLive();
}
function updateConnectLabel() {
  $("connectBtn").textContent = knownDevice ? `Reconnect to ${knownDevice.name || "adapter"}` : "Connect to adapter";
}

async function connectFlow(showAll) {
  demo = false; $("demoBanner").classList.add("hidden");
  await keepAwake(true);
  try {
    elm = new ElmBle(log);
    elm.onDisconnect = onAdapterLost;
    let device = knownDevice && !showAll ? knownDevice : null;
    let name;
    if (device) {
      setStatus(`Reconnecting to ${device.name || "adapter"}…`);
      try { name = await elm.connect(device); }
      catch (e) {
        log("Remembered adapter didn't answer: " + e.message);
        knownDevice = null; updateConnectLabel();
        device = null;
      }
    }
    if (!device) {
      setStatus("Pick your adapter (usually IOS-Vlink, Android-Vlink or V-LINK)…");
      device = await elm.pickDevice(showAll);
      name = await elm.connect(device);
    }
    knownDevice = device; updateConnectLabel();
    setStatus("Talking to the car…");
    await elm.init();
    setConnected(true, name);
    log(`Ready (${elm.isCan ? "CAN" : "protocol " + elm.protocol})`);
    await doScan();
  } catch (e) {
    log("Error: " + (e.name || "") + " " + e.message);
    setStatus(friendlyError(e), true);
    buzz([80, 60, 80]);
    if (elm) elm.disconnect();
    setConnected(false);
  } finally {
    keepAwake(false);
  }
}

let reconnecting = false;
async function onAdapterLost(byUser) {
  setConnected(false);
  if (byUser || demo) return;
  log("Connection lost");
  if (reconnecting) return;
  reconnecting = true;
  setStatus("Connection lost — reconnecting…", true);
  buzz(200);
  try {
    await sleep(1000);
    await elm.reconnect();
    setConnected(true, elm.device.name || "adapter");
    setStatus("Reconnected.");
    log("Reconnected");
    if (scanInterrupted) { scanInterrupted = false; await waitIdle(); exclusive(doScan); }
  } catch (e) {
    log("Reconnect failed: " + e.message);
    setStatus("Adapter disconnected. Check it's plugged in, then tap Reconnect.", true);
  } finally {
    reconnecting = false;
  }
}

$("connectBtn").onclick = () => exclusive(() => connectFlow(false));
$("showAll").onclick = (ev) => { ev.preventDefault(); exclusive(() => connectFlow(true)); };
$("scanBtn").onclick = () => exclusive(doScan);
$("disconnectBtn").onclick = () => { stopLive(); if (elm) elm.disconnect(); setConnected(false); setStatus("Disconnected."); };

// Chrome can remember the adapter so you skip the picker (when the browser supports it)
(async () => {
  try {
    if (navigator.bluetooth && navigator.bluetooth.getDevices) {
      const devs = await navigator.bluetooth.getDevices();
      if (devs.length) { knownDevice = devs[0]; updateConnectLabel(); log(`Remembered adapter: ${knownDevice.name}`); }
    }
  } catch {}
})();

// ---------- Scan ----------
async function doScan() {
  stopLive();
  setStatus("Scanning… (about 10 seconds)");
  await keepAwake(true);
  try {
    const r = demo ? demoData() : await elm.scan();
    lastResult = r;
    const level = render(r);
    saveHistory(r);
    renderHistory();
    buzz(level === "fail" ? [120, 80, 120] : level === "pass" ? 60 : [60, 60]);
    setStatus(`Scanned at ${new Date(r.at).toLocaleTimeString()}`);
  } catch (e) {
    log("Scan error: " + e.message);
    if (e.code === "disconnected") { scanInterrupted = true; return; } // auto-reconnect will rescan
    setStatus("Scan failed: " + friendlyError(e), true);
  } finally {
    keepAwake(false);
  }
}

function render(r) {
  const { status, codes } = r;
  $("results").classList.remove("hidden");

  const v = smogVerdict(status, codes, r.drive);
  $("verdict").className = "card verdict " + v.level;
  $("verdict").innerHTML = `<div class="big">${esc(v.title)}</div><p>${esc(v.detail)}</p>`;

  const list = [
    ...codes.stored.map((c) => [c, "Stored — this is what turned on the light", true]),
    ...codes.pending.filter((c) => !codes.stored.includes(c)).map((c) => [c, "Pending — seen once, not confirmed yet", false]),
    ...codes.permanent.filter((c) => !codes.stored.includes(c) && !codes.pending.includes(c)).map((c) => [c, "Permanent — clears itself after the fix is confirmed", false]),
  ];
  let freezeShown = false;
  $("codes").innerHTML = list.length
    ? list.map(([c, tag, stored]) => {
        const withFreeze = stored && !freezeShown && r.freeze;
        if (withFreeze) freezeShown = true;
        return codeHtml(c, tag, withFreeze ? r.freeze : null);
      }).join("")
    : `<div class="empty">No trouble codes. 👍</div>`;
  document.querySelectorAll(".code-head").forEach((h) => (h.onclick = () => h.parentElement.classList.toggle("open")));
  const first = document.querySelector(".code");
  if (first) first.classList.add("open");

  const mons = (status && status.monitors) || [];
  $("monitors").innerHTML = mons.length
    ? mons.map((m) => `<div class="row"><span>${esc(m.name)}</span><span class="${m.ready ? "ok" : "no"}">${m.ready ? "Ready" : "Not ready"}</span></div>`).join("")
    : `<div class="empty">No monitor data.</div>`;

  $("vehicle").innerHTML = vehicleHtml(r);
  $("clearBtn").classList.toggle("hidden", !list.length);
  return v.level;
}

function codeHtml(code, tag, freeze) {
  const d = lookupCode(code);
  const q = encodeURIComponent(`2007 Lexus IS250 ${code}`);
  return `
  <div class="code">
    <div class="code-head" role="button" tabindex="0">
      <span class="pill ${d.s}">${esc(code)}</span>
      <div><div class="code-title">${esc(d.t)}</div><div class="code-tag">${esc(tag)}</div></div>
    </div>
    <div class="code-body">
      <div>${esc(d.m)}</div>
      ${d.c && d.c.length ? `<h3>Likely causes — check in this order</h3><ol>${d.c.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>` : ""}
      ${d.f && d.f.length ? `<h3>Try first</h3><ul>${d.f.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      ${d.n ? `<div class="note">${esc(d.n)}</div>` : ""}
      ${freeze ? freezeHtml(freeze) : ""}
      <a class="lookup" href="https://www.google.com/search?q=${q}" target="_blank" rel="noopener">Look it up for your car →</a>
    </div>
  </div>`;
}

function fmt(pid, v) { const p = PIDS[pid]; return `${v}${p.unit ? (p.unit === "%" || p.unit.startsWith("°") ? "" : " ") + p.unit : ""}`; }

function freezeHtml(f) {
  const rows = Object.entries(f).map(([pid, v]) => `<div class="row"><span>${esc(PIDS[pid].label)}</span><span>${esc(fmt(pid, v))}</span></div>`).join("");
  const hint = trimHint(f);
  return `<h3>When the light came on (freeze frame)</h3><div class="mini">${rows}</div>${hint ? `<div class="note">${esc(hint)}</div>` : ""}`;
}

// Fuel trims tell you whether the computer is adding or pulling fuel
function trimHint(d) {
  const has1 = d["06"] != null || d["07"] != null, has2 = d["08"] != null || d["09"] != null;
  if (!has1 && !has2) return "";
  const b1 = (d["06"] ?? 0) + (d["07"] ?? 0), b2 = (d["08"] ?? 0) + (d["09"] ?? 0);
  const lean = (has1 && b1 > 10) || (has2 && b2 > 10), rich = (has1 && b1 < -10) || (has2 && b2 < -10);
  const both = has1 && has2 && ((b1 > 10 && b2 > 10) || (b1 < -10 && b2 < -10));
  if (lean) return `Fuel trims are high (+${Math.round(Math.max(b1, b2))}%): the computer is adding fuel to make up for extra air. ${both ? "Both banks → look at shared parts: MAF, fuel pressure, big vacuum leak." : "One bank → look for a leak on that side."}`;
  if (rich) return `Fuel trims are low (${Math.round(Math.min(b1, b2))}%): the computer is pulling fuel. Think leaking injector, dirty MAF, or stuck-open purge valve.`;
  return "Fuel trims look normal (within ±10%).";
}

function vehicleHtml(r) {
  const rows = [];
  if (r.vin) rows.push(["VIN", r.vin]);
  if (r.voltage != null) {
    const running = r.rpm > 300;
    let note;
    if (running) note = r.voltage < 13.2 ? " — low for engine running, check alternator" : r.voltage > 14.9 ? " — high, check alternator" : " — charging OK";
    else note = r.voltage < 12.2 ? " — weak battery" : r.voltage >= 12.4 ? " — battery OK" : " — a bit low";
    rows.push(["Battery", `${r.voltage} V${note}`]);
  }
  if (r.drive) {
    if (r.drive.warmups != null) rows.push(["Warm-ups since codes cleared", r.drive.warmups]);
    if (r.drive.miles != null) rows.push(["Miles since codes cleared", r.drive.miles]);
    if (r.drive.milMiles) rows.push(["Miles driven with light on", r.drive.milMiles]);
  }
  return rows.length ? rows.map(([k, v]) => `<div class="row"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join("") : `<div class="empty">No vehicle info.</div>`;
}

// ---------- Live data ----------
let liveTimer = null, liveOn = false;
function stopLive() {
  liveOn = false;
  clearTimeout(liveTimer);
  $("liveBtn").textContent = "Live data";
  $("liveCard").classList.add("hidden");
}
async function liveLoop() {
  if (!liveOn) return;
  try {
    const d = demo ? demoLive() : await elm.live();
    if (!liveOn) return;
    const order = ["0C", "05", "0D", "06", "07", "08", "09", "10", "0F"];
    $("live").innerHTML = order.filter((p) => d[p] != null)
      .map((p) => `<div class="tile"><div class="tv">${esc(fmt(p, d[p]))}</div><div class="tl">${esc(PIDS[p].label)}</div></div>`).join("") || `<div class="empty">Car isn't sending live data.</div>`;
    const hint = trimHint(d);
    $("liveHint").textContent = hint ? hint + " (Most useful at warm idle and at a steady 2,500 rpm.)" : "";
  } catch (e) {
    log("Live data error: " + e.message);
    if (e.code === "disconnected") return stopLive();
  }
  if (liveOn) liveTimer = setTimeout(liveLoop, 500);
}
$("liveBtn").onclick = () => {
  if (liveOn) return stopLive();
  if (busy) return;
  liveOn = true;
  $("liveBtn").textContent = "Stop live data";
  $("liveCard").classList.remove("hidden");
  $("live").innerHTML = `<div class="empty">Reading…</div>`;
  keepAwake(true);
  liveLoop();
};
document.addEventListener("visibilitychange", () => { if (document.hidden) stopLive(); });

// ---------- Clear ----------
$("clearBtn").onclick = () => exclusive(async () => {
  const ok = confirm(
    "Clear codes?\n\nOnly do this AFTER the problem is fixed.\n\nClearing resets every smog readiness monitor — you'll need to drive about a week before you can pass smog. If the problem isn't fixed, the light will come back.\n\nTip: engine OFF, key ON."
  );
  if (!ok) return;
  if (demo) { setStatus("Demo: codes would be cleared."); return; }
  try {
    setStatus("Clearing…");
    const done = await elm.clear();
    if (!done) { setStatus("The car didn't confirm the clear. Engine OFF, key ON, and try again.", true); return; }
    log("Codes cleared");
    await doScan();
    setStatus("Codes cleared. Readiness monitors are reset — drive normally for about a week before smog.");
  } catch (e) {
    setStatus(friendlyError(e), true);
  }
});

// ---------- Share report ----------
function reportText(r) {
  const v = smogVerdict(r.status, r.codes, r.drive);
  const lines = [`2007 Lexus IS250 scan — ${new Date(r.at).toLocaleString()}`];
  if (r.vin) lines.push(`VIN: ${r.vin}`);
  lines.push(`Smog: ${v.title}`, `Check engine light: ${r.status && r.status.mil ? "ON" : "off"}`);
  const sec = (name, arr) => { if (arr.length) lines.push(`${name}: ` + arr.map((c) => `${c} (${lookupCode(c).t})`).join("; ")); };
  sec("Stored codes", r.codes.stored); sec("Pending codes", r.codes.pending); sec("Permanent codes", r.codes.permanent);
  if (!r.codes.stored.length && !r.codes.pending.length && !r.codes.permanent.length) lines.push("Codes: none");
  if (r.status) {
    const nr = r.status.monitors.filter((m) => !m.ready).map((m) => m.name);
    lines.push(`Monitors not ready: ${nr.length ? nr.join(", ") : "none"}`);
  }
  if (r.freeze) lines.push("Freeze frame: " + Object.entries(r.freeze).map(([p, val]) => `${PIDS[p].label} ${fmt(p, val)}`).join(", "));
  if (r.voltage != null) lines.push(`Battery: ${r.voltage} V`);
  if (r.drive && r.drive.miles != null) lines.push(`Since codes cleared: ${r.drive.warmups ?? "?"} warm-ups, ${r.drive.miles} mi`);
  return lines.join("\n");
}
$("shareBtn").onclick = async () => {
  if (!lastResult) return;
  const text = reportText(lastResult);
  try {
    if (navigator.share) await navigator.share({ title: "IS250 scan report", text });
    else { await navigator.clipboard.writeText(text); setStatus("Report copied — paste it into a text or email."); }
  } catch (e) {
    if (e.name !== "AbortError") { try { await navigator.clipboard.writeText(text); setStatus("Report copied."); } catch { setStatus("Couldn't share the report.", true); } }
  }
};

// ---------- History (kept on this phone only) ----------
const HKEY = "is250.history.v1";
function loadHistory() { try { return JSON.parse(localStorage.getItem(HKEY)) || []; } catch { return []; } }
function saveHistory(r) {
  if (demo) return;
  try {
    const h = loadHistory();
    h.unshift({
      at: r.at, mil: !!(r.status && r.status.mil),
      codes: [...r.codes.stored, ...r.codes.pending.map((c) => c + "*")],
      notReady: r.status ? r.status.monitors.filter((m) => !m.ready).length : null,
      miles: r.drive ? r.drive.miles : null,
    });
    localStorage.setItem(HKEY, JSON.stringify(h.slice(0, 30)));
  } catch {}
}
function renderHistory() {
  const h = loadHistory();
  $("historyCard").classList.toggle("hidden", !h.length);
  $("history").innerHTML = h.slice(0, 10).map((x) => `
    <div class="row"><span>${esc(new Date(x.at).toLocaleDateString(undefined, { month: "short", day: "numeric" }))} · ${x.mil ? "🔴 light on" : "light off"}${x.codes.length ? " · " + esc(x.codes.join(", ")) : ""}</span>
    <span class="${x.notReady ? "no" : "ok"}">${x.notReady == null ? "" : x.notReady ? x.notReady + " not ready" : "all ready"}</span></div>`).join("");
}
$("clearHistory").onclick = () => { try { localStorage.removeItem(HKEY); } catch {} renderHistory(); };

// ---------- Demo ----------
$("demoBtn").onclick = () => exclusive(async () => {
  demo = true;
  $("demoBanner").classList.remove("hidden");
  $("connectedBtns").classList.remove("hidden");
  await doScan();
});
function demoData() {
  return {
    at: Date.now(), vin: "JTHBK262X72000000", voltage: 12.5, rpm: 0,
    status: {
      mil: true, dtcCount: 1,
      monitors: [
        { name: "Misfire", ready: true }, { name: "Fuel system", ready: true }, { name: "Components", ready: true },
        { name: "Catalytic converter", ready: false }, { name: "Fuel vapor (EVAP)", ready: false },
        { name: "Oxygen sensors", ready: true }, { name: "Oxygen sensor heaters", ready: true },
      ],
    },
    codes: { stored: ["P0171"], pending: ["P0174"], permanent: [] },
    drive: { warmups: 14, miles: 96, milMiles: 41 },
    freeze: { "05": 189, "0C": 812, "0D": 0, "04": 24, "06": 6.3, "07": 14.1, "08": 4.7, "09": 12.5 },
  };
}
function demoLive() {
  const j = () => Math.round((Math.random() - 0.5) * 40) / 10;
  return { "0C": 700 + Math.round(Math.random() * 40), "05": 192, "0D": 0, "06": Math.round((5 + j()) * 10) / 10, "07": 14.1, "08": Math.round((4 + j()) * 10) / 10, "09": 12.5, "10": 3.1, "0F": 78 };
}

// ---------- Copy log ----------
$("copyLog").onclick = async () => {
  try { await navigator.clipboard.writeText(logLines.join("\n")); setStatus("Log copied — paste it to Claude."); }
  catch { setStatus("Couldn't copy — long-press the log text instead.", true); }
};

// ---------- Startup ----------
if (!navigator.bluetooth) {
  setStatus("This browser can't use Bluetooth. Open this page in Chrome (Samsung Internet may not work). You can still try the demo.", true);
}
renderHistory();

if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch((e) => log("Offline mode unavailable: " + e.message));
}
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; $("installBtn").classList.remove("hidden"); });
$("installBtn").onclick = async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $("installBtn").classList.add("hidden");
};
window.addEventListener("appinstalled", () => $("installBtn").classList.add("hidden"));
window.addEventListener("error", (e) => log("App error: " + e.message));
window.addEventListener("unhandledrejection", (e) => log("App error: " + (e.reason && e.reason.message)));
