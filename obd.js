// ELM327-over-Bluetooth-LE transport + OBD2 response parsing.

// ---------- Parsing (pure functions, no Bluetooth) ----------

// Turn a raw ELM327 reply into a list of clean hex messages.
// Handles ISO-TP multi-frame replies ("0:..", "1:..") and multiple ECUs answering.
function elmMessages(raw) {
  const lines = raw
    .replace(/>/g, "")
    .toUpperCase()
    .split(/[\r\n]+/)
    .map((l) => l.replace(/\s+/g, ""))
    .filter((l) => l && !/^(SEARCHING|BUSINIT|OK$)/.test(l));

  const msgs = [];
  let frame = null; // { len, data }
  for (const line of lines) {
    const m = line.match(/^([0-9A-F]):([0-9A-F]*)$/);
    if (m) {
      if (!frame) frame = { len: null, data: "" };
      frame.data += m[2];
      continue;
    }
    if (/^[0-9A-F]{3}$/.test(line)) {
      // Byte count line that starts a multi-frame message
      if (frame) msgs.push(finishFrame(frame));
      frame = { len: parseInt(line, 16), data: "" };
      continue;
    }
    if (frame) { msgs.push(finishFrame(frame)); frame = null; }
    if (/^[0-9A-F]+$/.test(line)) msgs.push(line);
  }
  if (frame) msgs.push(finishFrame(frame));
  return msgs;
}
function finishFrame(f) {
  return f.len ? f.data.slice(0, f.len * 2) : f.data;
}

function isElmError(raw) {
  return /NO DATA|UNABLE TO CONNECT|CAN ERROR|BUS ERROR|STOPPED|ERROR|\?/.test(raw.toUpperCase());
}

function decodeDtc(hex4) {
  const n = parseInt(hex4[0], 16);
  return "PCBU"[n >> 2] + (n & 3) + hex4.slice(1);
}

// Parse a mode 03 / 07 / 0A reply. respByte: "43", "47" or "4A".
function parseDtcs(raw, respByte, isCan) {
  const codes = new Set();
  if (isElmError(raw)) return [];
  for (const msg of elmMessages(raw)) {
    const at = msg.indexOf(respByte);
    if (at !== 0) continue;
    let data = msg.slice(2);
    if (isCan) {
      const count = parseInt(data.slice(0, 2), 16);
      data = data.slice(2, 2 + count * 4);
    }
    for (let i = 0; i + 4 <= data.length; i += 4) {
      const pair = data.slice(i, i + 4);
      if (pair !== "0000") codes.add(decodeDtc(pair));
    }
  }
  return [...codes];
}

const SPARK_MONITORS = [
  "Catalytic converter", "Heated catalyst", "Fuel vapor (EVAP)", "Secondary air",
  "A/C refrigerant", "Oxygen sensors", "Oxygen sensor heaters", "EGR / VVT",
];

// Parse mode 01 PID 01 (monitor status since codes cleared).
function parseStatus(raw) {
  let best = null, anyMil = false;
  for (const msg of elmMessages(raw)) {
    const i = msg.indexOf("4101");
    if (i !== 0 || msg.length < 12) continue;
    const [A, B, C, D] = [0, 1, 2, 3].map((k) => parseInt(msg.substr(4 + k * 2, 2), 16));
    const s = { mil: !!(A & 0x80), dtcCount: A & 0x7f, monitors: [] };
    const cont = [["Misfire", 0], ["Fuel system", 1], ["Components", 2]];
    for (const [name, bit] of cont) {
      if (B & (1 << bit)) s.monitors.push({ name, ready: !(B & (1 << (bit + 4))), continuous: true });
    }
    const diesel = !!(B & 0x08);
    if (!diesel) {
      SPARK_MONITORS.forEach((name, bit) => {
        if (C & (1 << bit)) s.monitors.push({ name, ready: !(D & (1 << bit)), continuous: false });
      });
    }
    // If several modules answer (engine + transmission), keep the one reporting the most monitors.
    anyMil = anyMil || s.mil;
    if (!best || s.monitors.length > best.monitors.length) best = s;
  }
  if (best) best.mil = anyMil;
  return best;
}

// Smog verdict for a 2000+ gasoline car in California
function smogVerdict(status, codes) {
  if (!status) return { level: "unknown", title: "No data yet", detail: "Run a scan first." };
  if (status.mil || codes.stored.length) {
    return { level: "fail", title: "Would FAIL smog", detail: "The check engine light is on (or there are stored codes). Fix the cause first — clearing the code won't work, it resets the readiness monitors." };
  }
  const notReady = status.monitors.filter((m) => !m.ready);
  if (notReady.length === 0) {
    if (codes.pending.length) return { level: "warn", title: "Likely pass — but watch out", detail: "All monitors are ready, but there's a pending code that could turn the light on soon." };
    return { level: "pass", title: "Looks ready for smog", detail: "Light off, no codes, all monitors ready. This covers the computer check — the station also does a visual inspection." };
  }
  const onlyEvap = notReady.length === 1 && /EVAP/.test(notReady[0].name);
  return {
    level: "warn",
    title: onlyEvap ? "Almost ready (EVAP not ready)" : `Not ready yet — ${notReady.length} monitor${notReady.length > 1 ? "s" : ""} incomplete`,
    detail: onlyEvap
      ? "California has historically let EVAP be incomplete on 2000+ cars, but newer rules are phasing in a requirement that ALL monitors be ready. Safest to drive a few more days."
      : "Drive normally for about a week (mix of highway and city, a couple of cold starts) and scan again. Don't clear codes in the meantime.",
  };
}

// ---------- Bluetooth LE transport ----------

const BLE_SERVICES = [
  "0000fff0-0000-1000-8000-00805f9b34fb", // Vgate iCar Pro BLE, OBDLink CX, many clones
  "0000ffe0-0000-1000-8000-00805f9b34fb",
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2", // Vgate iCar Pro BLE (alt)
  "000018f0-0000-1000-8000-00805f9b34fb",
  "0000ae30-0000-1000-8000-00805f9b34fb",
];

class ElmBle {
  constructor(log) {
    this.log = log || (() => {});
    this.buf = "";
    this.waiter = null;
    this.queue = Promise.resolve();
    this.isCan = true;
    this.onDisconnect = null;
  }

  // Pass a previously paired device to skip the picker (Chrome remembers it).
  async connect(knownDevice) {
    if (!navigator.bluetooth) throw new Error("This browser can't use Bluetooth. Open this page in Chrome.");
    if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability())) {
      throw new Error("Bluetooth is off. Swipe down from the top of the screen and turn on Bluetooth.");
    }
    this.device = knownDevice || (await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES }));
    this.device.addEventListener("gattserverdisconnected", () => this.onDisconnect && this.onDisconnect());
    this.log(`Connecting to ${this.device.name || "adapter"}…`);
    let server;
    for (let attempt = 1; ; attempt++) {
      // Android's Bluetooth stack sometimes fails the first GATT connect; a retry usually works.
      try { server = await this.device.gatt.connect(); break; }
      catch (e) {
        if (attempt >= 3) throw new Error("Couldn't connect to the adapter. Make sure it's plugged in and the key is ON, then try again.");
        this.log(`Connect attempt ${attempt} failed (${e.message}), retrying…`);
        await new Promise((r) => setTimeout(r, 700));
      }
    }

    for (const uuid of BLE_SERVICES) {
      let svc;
      try { svc = await server.getPrimaryService(uuid); } catch { continue; }
      const chars = await svc.getCharacteristics();
      const notify = chars.find((c) => c.properties.notify || c.properties.indicate);
      const write = chars.find((c) => c.properties.write || c.properties.writeWithoutResponse);
      if (notify && write) {
        this.rx = notify; this.tx = write;
        await notify.startNotifications();
        notify.addEventListener("characteristicvaluechanged", (e) => this._onData(e.target.value));
        this.log(`Using service ${uuid.slice(4, 8)}`);
        return this.device.name || "adapter";
      }
    }
    throw new Error("Connected, but this adapter's data channel wasn't recognized. Send the log to Claude.");
  }

  disconnect() {
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
  }

  _onData(dv) {
    this.buf += new TextDecoder().decode(dv);
    if (this.buf.includes(">") && this.waiter) {
      const out = this.buf; this.buf = "";
      const w = this.waiter; this.waiter = null;
      w.resolve(out);
    }
  }

  async _write(str) {
    const bytes = new TextEncoder().encode(str);
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      if (this.tx.properties.writeWithoutResponse && this.tx.writeValueWithoutResponse) await this.tx.writeValueWithoutResponse(chunk);
      else if (this.tx.writeValueWithResponse) await this.tx.writeValueWithResponse(chunk);
      else await this.tx.writeValue(chunk);
    }
  }

  // Send one command, wait for the ">" prompt. Commands are queued so they never overlap.
  send(cmd, timeoutMs = 5000) {
    const run = async () => {
      this.buf = "";
      const reply = new Promise((resolve, reject) => {
        const t = setTimeout(() => { this.waiter = null; reject(new Error(`No reply to ${cmd}`)); }, timeoutMs);
        this.waiter = { resolve: (v) => { clearTimeout(t); resolve(v); } };
      });
      this.log(`→ ${cmd}`);
      await this._write(cmd + "\r");
      const out = await reply;
      this.log(`← ${out.replace(/[\r\n>]+/g, " ").trim()}`);
      return out.replace(new RegExp("^" + cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), ""); // drop echo if any
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async init() {
    await this.send("ATZ", 4000).catch(() => this.send("ATZ", 4000));
    for (const c of ["ATE0", "ATL0", "ATS0", "ATH0", "ATAT1", "ATSP0"]) await this.send(c);
    const r = await this.send("0100", 20000);
    if (!/4100/.test(r.replace(/\s/g, ""))) {
      throw new Error("Adapter is on, but the car isn't answering. Make sure the key is in ON (or the engine is running), then try again.");
    }
    const dp = (await this.send("ATDPN")).replace(/[^0-9A-F]/gi, "").toUpperCase().replace(/^A/, "");
    this.isCan = ["6", "7", "8", "9", "A"].includes(dp[0]);
    this.log(`Protocol ${dp} (${this.isCan ? "CAN" : "older"})`);
    this.dp = dp;
  }

  async scan() {
    const statusRaw = await this.send("0101");
    const stored = parseDtcs(await this.send("03", 8000), "43", this.isCan);
    const pending = parseDtcs(await this.send("07", 8000), "47", this.isCan);
    let permanent = [];
    try { permanent = parseDtcs(await this.send("0A", 8000), "4A", this.isCan); } catch {}
    return { status: parseStatus(statusRaw), codes: { stored, pending, permanent } };
  }

  async clear() {
    const r = await this.send("04", 8000);
    return /44/.test(r);
  }
}

if (typeof module !== "undefined") module.exports = { elmMessages, parseDtcs, parseStatus, decodeDtc, smogVerdict };
