const $ = (id) => document.getElementById(id);
const logLines = [];
function log(msg) {
  logLines.push(`${new Date().toLocaleTimeString()}  ${msg}`);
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

function setConnected(on, name) {
  $("dot").className = "dot" + (on ? " on" : "");
  $("connText").textContent = on ? name : "Not connected";
  $("connectBtn").classList.toggle("hidden", on);
  $("scanBtn").classList.toggle("hidden", !on);
}

$("connectBtn").onclick = async () => {
  demo = false; $("demoBanner").classList.add("hidden");
  $("connectBtn").disabled = true;
  try {
    elm = new ElmBle(log);
    elm.onDisconnect = () => { setConnected(false); setStatus("Adapter disconnected.", true); log("Disconnected"); };
    setStatus("Pick your adapter in the list (often named IOS-Vlink, V-LINK or OBDLink)…");
    const name = await elm.connect();
    setStatus("Talking to the car…");
    await elm.init();
    setConnected(true, name);
    setStatus("Connected. Scanning…");
    await runScan();
  } catch (e) {
    log("Error: " + e.message);
    setStatus(e.name === "NotFoundError" ? "No adapter picked." : e.message, true);
    if (elm) elm.disconnect();
  } finally {
    $("connectBtn").disabled = false;
  }
};

$("scanBtn").onclick = () => runScan();

async function runScan() {
  $("scanBtn").disabled = true;
  setStatus("Scanning…");
  try {
    const r = demo ? demoData() : await elm.scan();
    render(r);
    setStatus(`Scanned at ${new Date().toLocaleTimeString()}`);
  } catch (e) {
    log("Scan error: " + e.message);
    setStatus("Scan failed: " + e.message, true);
  } finally {
    $("scanBtn").disabled = false;
  }
}

function render({ status, codes }) {
  $("results").classList.remove("hidden");

  // Verdict
  const v = smogVerdict(status, codes);
  $("verdict").className = "card verdict " + v.level;
  $("verdict").innerHTML = `<div class="big">${esc(v.title)}</div><p>${esc(v.detail)}</p>`;

  // Codes
  const list = [
    ...codes.stored.map((c) => [c, "Stored — this is what turned on the light"]),
    ...codes.pending.filter((c) => !codes.stored.includes(c)).map((c) => [c, "Pending — seen once, not confirmed yet"]),
    ...codes.permanent.filter((c) => !codes.stored.includes(c) && !codes.pending.includes(c)).map((c) => [c, "Permanent — clears itself after the fix is confirmed"]),
  ];
  $("codes").innerHTML = list.length
    ? list.map(([c, tag]) => codeHtml(c, tag)).join("")
    : `<div class="empty">No trouble codes. 👍</div>`;
  document.querySelectorAll(".code-head").forEach((h) => (h.onclick = () => h.parentElement.classList.toggle("open")));
  const first = document.querySelector(".code");
  if (first) first.classList.add("open");

  // Monitors
  const mons = (status && status.monitors) || [];
  $("monitors").innerHTML = mons.length
    ? mons.map((m) => `<div class="mon"><span>${esc(m.name)}</span><span class="${m.ready ? "ok" : "no"}">${m.ready ? "Ready" : "Not ready"}</span></div>`).join("")
    : `<div class="empty">No monitor data.</div>`;

  $("clearBtn").classList.toggle("hidden", !list.length);
}

function codeHtml(code, tag) {
  const d = lookupCode(code);
  const q = encodeURIComponent(`2007 Lexus IS250 ${code}`);
  return `
  <div class="code">
    <div class="code-head">
      <span class="pill ${d.s}">${esc(code)}</span>
      <div><div class="code-title">${esc(d.t)}</div><div class="code-tag">${esc(tag)}</div></div>
    </div>
    <div class="code-body">
      <div>${esc(d.m)}</div>
      ${d.c && d.c.length ? `<h3>Likely causes — check in this order</h3><ol>${d.c.map((x) => `<li>${esc(x)}</li>`).join("")}</ol>` : ""}
      ${d.f && d.f.length ? `<h3>Try first</h3><ul>${d.f.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : ""}
      ${d.n ? `<div class="note">${esc(d.n)}</div>` : ""}
      <a class="lookup" href="https://www.google.com/search?q=${q}" target="_blank" rel="noopener">Look it up for your car →</a>
    </div>
  </div>`;
}

$("clearBtn").onclick = async () => {
  const ok = confirm(
    "Clear codes?\n\nOnly do this AFTER the problem is fixed.\n\nClearing resets all smog readiness monitors — you'll need to drive about a week before you can pass smog. If the problem isn't fixed, the light will come back."
  );
  if (!ok) return;
  if (demo) { setStatus("Demo: codes would be cleared."); return; }
  try {
    setStatus("Clearing…");
    const done = await elm.clear();
    setStatus(done ? "Codes cleared. Scanning again…" : "Car didn't confirm the clear (engine running? Try key ON, engine off).", !done);
    if (done) await runScan();
  } catch (e) {
    setStatus("Clear failed: " + e.message, true);
  }
};

$("demoBtn").onclick = () => {
  demo = true;
  $("demoBanner").classList.remove("hidden");
  runScan();
};

$("copyLog").onclick = async () => {
  try { await navigator.clipboard.writeText(logLines.join("\n")); setStatus("Log copied."); }
  catch { setStatus("Couldn't copy — long-press the log text instead.", true); }
};

function demoData() {
  return {
    status: {
      mil: true, dtcCount: 1,
      monitors: [
        { name: "Misfire", ready: true }, { name: "Fuel system", ready: true }, { name: "Components", ready: true },
        { name: "Catalytic converter", ready: false }, { name: "Fuel vapor (EVAP)", ready: false },
        { name: "Oxygen sensors", ready: true }, { name: "Oxygen sensor heaters", ready: true },
      ],
    },
    codes: { stored: ["P0171"], pending: ["P0174"], permanent: [] },
  };
}

if (!navigator.bluetooth) {
  setStatus("This browser can't use Bluetooth. On iPhone, open this page in Bluefy. You can still try the demo.");
}
