// ELM327-over-Bluetooth-LE transport + OBD2 response parsing.
// Target: Vgate iCar Pro BLE 4.0 on a 2007 Lexus IS250 (ISO 15765-4 CAN, 11-bit, 500 kbps).

// =====================================================================
// Parsing (pure functions — unit tested in Node, no Bluetooth needed)
// =====================================================================

// Turn a raw ELM327 reply into a list of clean hex messages.
// Handles ISO-TP multi-frame replies ("014" / "0:.." / "1:..") and several ECUs answering.
function elmMessages(raw) {
  const lines = String(raw)
    .replace(/>/g, "")
    .toUpperCase()
    .split(/[\r\n]+/)
    .map((l) => l.replace(/\s+/g, ""))
    .filter((l) => l && !/^(SEARCHING|BUSINIT|OK$|ELM327)/.test(l));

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

const ELM_ERRORS = /NO DATA|UNABLE TO CONNECT|CAN ERROR|BUS ERROR|BUS BUSY|BUFFER FULL|STOPPED|FB ERROR|DATA ERROR|<RX ERROR|ACT ALERT|LV RESET|\?/;
function isElmError(raw) {
  return ELM_ERRORS.test(String(raw).toUpperCase());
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
    if (msg.indexOf(respByte) !== 0) continue;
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

// Mode 01 PID 01: check engine light + readiness monitors since codes were cleared.
function parseStatus(raw) {
  let best = null, anyMil = false;
  for (const msg of elmMessages(raw)) {
    if (msg.indexOf("4101") !== 0 || msg.length < 12) continue;
    const [A, B, C, D] = [0, 1, 2, 3].map((k) => parseInt(msg.substr(4 + k * 2, 2), 16));
    const s = { mil: !!(A & 0x80), dtcCount: A & 0x7f, monitors: [] };
    for (const [name, bit] of [["Misfire", 0], ["Fuel system", 1], ["Components", 2]]) {
      if (B & (1 << bit)) s.monitors.push({ name, ready: !(B & (1 << (bit + 4))), continuous: true });
    }
    if (!(B & 0x08)) {
      SPARK_MONITORS.forEach((name, bit) => {
        if (C & (1 << bit)) s.monitors.push({ name, ready: !(D & (1 << bit)), continuous: false });
      });
    }
    anyMil = anyMil || s.mil;
    // Engine and transmission modules may both answer; keep the one reporting the most monitors.
    if (!best || s.monitors.length > best.monitors.length) best = s;
  }
  if (best) best.mil = anyMil;
  return best;
}

// Data bytes of a single-PID reply for mode 01 ("41") or mode 02 ("42", with frame byte).
function pidBytes(raw, mode, pid) {
  if (isElmError(raw)) return null;
  const head = (mode === "02" ? "42" : "41") + pid + (mode === "02" ? "00" : "");
  for (const msg of elmMessages(raw)) {
    if (msg.indexOf(head) === 0) {
      const hex = msg.slice(head.length);
      const out = [];
      for (let i = 0; i + 2 <= hex.length; i += 2) out.push(parseInt(hex.substr(i, 2), 16));
      return out.length ? out : null;
    }
  }
  return null;
}

const cToF = (c) => Math.round(c * 9 / 5 + 32);
const kmToMi = (km) => Math.round(km * 0.621371);
const trim = (a) => Math.round(((a - 128) * 100 / 128) * 10) / 10;

// PID → { label, unit, decode(bytes) }. Units are US (°F, mph, miles).
const PIDS = {
  "04": { label: "Engine load", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
  "05": { label: "Coolant temp", unit: "°F", dec: (b) => cToF(b[0] - 40) },
  "06": { label: "Short-term fuel trim B1", unit: "%", dec: (b) => trim(b[0]) },
  "07": { label: "Long-term fuel trim B1", unit: "%", dec: (b) => trim(b[0]) },
  "08": { label: "Short-term fuel trim B2", unit: "%", dec: (b) => trim(b[0]) },
  "09": { label: "Long-term fuel trim B2", unit: "%", dec: (b) => trim(b[0]) },
  "0C": { label: "RPM", unit: "rpm", dec: (b) => Math.round((b[0] * 256 + b[1]) / 4) },
  "0D": { label: "Speed", unit: "mph", dec: (b) => kmToMi(b[0]) },
  "0F": { label: "Intake air temp", unit: "°F", dec: (b) => cToF(b[0] - 40) },
  "10": { label: "Airflow (MAF)", unit: "g/s", dec: (b) => Math.round((b[0] * 256 + b[1]) / 10) / 10 },
  "21": { label: "Miles with light on", unit: "mi", dec: (b) => kmToMi(b[0] * 256 + b[1]) },
  "30": { label: "Warm-ups since cleared", unit: "", dec: (b) => b[0] },
  "31": { label: "Miles since cleared", unit: "mi", dec: (b) => kmToMi(b[0] * 256 + b[1]) },
  "42": { label: "Computer voltage", unit: "V", dec: (b) => Math.round((b[0] * 256 + b[1]) / 100) / 10 },
};

function decodePid(raw, mode, pid) {
  const b = pidBytes(raw, mode, pid);
  if (!b || !PIDS[pid]) return null;
  try { const v = PIDS[pid].dec(b); return Number.isFinite(v) ? v : null; } catch { return null; }
}

// Mode 09 PID 02: VIN (17 ASCII characters).
function parseVin(raw) {
  if (isElmError(raw)) return null;
  for (const msg of elmMessages(raw)) {
    const i = msg.indexOf("4902");
    if (i !== 0) continue;
    let hex = msg.slice(4);
    // CAN replies have a 1-byte item count first; older protocols prefix every line differently.
    if (hex.length >= 36) hex = hex.slice(hex.length - 34);
    let vin = "";
    for (let k = 0; k + 2 <= hex.length; k += 2) {
      const c = parseInt(hex.substr(k, 2), 16);
      if (c >= 0x30 && c <= 0x5a) vin += String.fromCharCode(c);
    }
    if (vin.length >= 17) return vin.slice(-17);
  }
  // Older protocols: one line per chunk, each starting 4902 + sequence byte
  let vin = "";
  for (const msg of elmMessages(raw)) {
    if (msg.indexOf("4902") !== 0) continue;
    const hex = msg.slice(6);
    for (let k = 0; k + 2 <= hex.length; k += 2) {
      const c = parseInt(hex.substr(k, 2), 16);
      if (c >= 0x30 && c <= 0x5a) vin += String.fromCharCode(c);
    }
  }
  return vin.length >= 17 ? vin.slice(-17) : null;
}

// Mode 01 PID 42 isn't on every car; ATRV reads voltage at the adapter's pin instead.
function parseAtrv(raw) {
  const m = String(raw).match(/(\d{1,2}(?:\.\d)?)\s*V/i);
  return m ? parseFloat(m[1]) : null;
}

// Smog verdict for a 2000+ gasoline car in California
function smogVerdict(status, codes, drive) {
  if (!status) return { level: "unknown", title: "No data yet", detail: "Run a scan first." };
  if (status.mil || codes.stored.length) {
    return { level: "fail", title: "Would FAIL smog", detail: "The check engine light is on (or there are stored codes). Fix the cause first — clearing the code won't work, it resets the readiness monitors." };
  }
  const notReady = status.monitors.filter((m) => !m.ready);
  if (notReady.length === 0) {
    if (codes.pending.length) return { level: "warn", title: "Likely pass — but watch out", detail: "All monitors are ready, but there's a pending code that could turn the light on soon." };
    if (codes.permanent.length) return { level: "warn", title: "Permanent code still stored", detail: "A permanent code clears itself after the car confirms the fix over a few more drives. Some stations fail cars with permanent codes — drive a few more days." };
    return { level: "pass", title: "Looks ready for smog", detail: "Light off, no codes, all monitors ready. This covers the computer check — the station also does a visual inspection." };
  }
  const onlyEvap = notReady.length === 1 && /EVAP/.test(notReady[0].name);
  const progress = drive && drive.warmups != null
    ? ` So far: ${drive.warmups} warm-up${drive.warmups === 1 ? "" : "s"}${drive.miles != null ? ` and ${drive.miles} miles` : ""} since codes were cleared.`
    : "";
  return {
    level: "warn",
    title: onlyEvap ? "Almost ready (EVAP not ready)" : `Not ready yet — ${notReady.length} monitor${notReady.length > 1 ? "s" : ""} incomplete`,
    detail: (onlyEvap
      ? "California has historically let EVAP be incomplete on 2000+ cars, but newer rules are phasing in a requirement that ALL monitors be ready. Safest to drive a few more days."
      : "Drive normally for about a week (mix of highway and city, a couple of overnight cold starts) and scan again. Don't clear codes in the meantime.") + progress,
  };
}

// =====================================================================
// Bluetooth LE transport
// =====================================================================

const BLE_SERVICES = [
  "e7810a71-73ae-499d-8c15-faa9aef0c3f2", // Vgate iCar Pro BLE 4.0
  "0000fff0-0000-1000-8000-00805f9b34fb", // OBDLink CX, many ELM327 BLE adapters
  "0000ffe0-0000-1000-8000-00805f9b34fb", // HM-10 style clones
  "000018f0-0000-1000-8000-00805f9b34fb",
  "0000ae30-0000-1000-8000-00805f9b34fb",
];
const ADAPTER_NAMES = ["IOS-Vlink", "Android-Vlink", "V-LINK", "VLINK", "vLinker", "iCar", "OBD", "OBDII", "OBDLink", "ELM", "Viecar"];

class ElmError extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}

class ElmBle {
  constructor(log) {
    this.log = log || (() => {});
    this.buf = "";
    this.waiter = null;
    this.queue = Promise.resolve();
    this.isCan = true;
    this.onDisconnect = null;
    this.userDisconnect = false;
    this._onValue = (e) => this._onData(e.target.value);
  }

  get connected() { return !!(this.device && this.device.gatt.connected && this.tx); }

  async pickDevice(showAll) {
    if (!navigator.bluetooth) throw new ElmError("This browser can't use Bluetooth. Open this page in Chrome.", "nobt");
    if (navigator.bluetooth.getAvailability && !(await navigator.bluetooth.getAvailability())) {
      throw new ElmError("Bluetooth is off. Swipe down from the top of the screen and turn on Bluetooth.", "btoff");
    }
    const opts = showAll
      ? { acceptAllDevices: true, optionalServices: BLE_SERVICES }
      : { filters: [...ADAPTER_NAMES.map((n) => ({ namePrefix: n })), ...BLE_SERVICES.map((s) => ({ services: [s] }))], optionalServices: BLE_SERVICES };
    return navigator.bluetooth.requestDevice(opts);
  }

  // Connect to a device (from pickDevice, or one Chrome remembered).
  async connect(device) {
    this.device = device;
    this.userDisconnect = false;
    if (!this._listening) {
      device.addEventListener("gattserverdisconnected", () => this._handleDisconnect());
      this._listening = true;
    }
    this.log(`Connecting to ${device.name || "adapter"}…`);
    const server = await this._gattConnect();
    await this._findChannel(server);
    return device.name || "adapter";
  }

  async _gattConnect() {
    for (let attempt = 1; ; attempt++) {
      // Android's Bluetooth stack often fails the first GATT connect; a retry usually works.
      try { return await this.device.gatt.connect(); }
      catch (e) {
        if (attempt >= 3) throw new ElmError("Couldn't connect to the adapter. Make sure it's plugged in and the key is ON, then try again.", "gatt");
        this.log(`Connect attempt ${attempt} failed (${e.message}), retrying…`);
        await sleep(800 * attempt);
      }
    }
  }

  // Try each known service; keep the first one that actually answers like an ELM327.
  async _findChannel(server) {
    for (const uuid of BLE_SERVICES) {
      let svc;
      try { svc = await server.getPrimaryService(uuid); } catch { continue; }
      let chars;
      try { chars = await svc.getCharacteristics(); } catch { continue; }
      const notify = chars.find((c) => c.properties.notify || c.properties.indicate);
      const write = chars.find((c) => c.properties.writeWithoutResponse || c.properties.write);
      if (!notify || !write) continue;
      this.rx = notify; this.tx = write;
      try {
        await notify.startNotifications();
        notify.removeEventListener("characteristicvaluechanged", this._onValue); // never double-subscribe on reconnect
        notify.addEventListener("characteristicvaluechanged", this._onValue);
        const r = await this.send("ATI", 2500);
        if (/ELM|V\d|OBD|STN/i.test(r) || r.trim() === "") {
          this.log(`Using service ${uuid.slice(0, 8)} (${r.trim() || "no ID"})`);
          return;
        }
      } catch (e) {
        this.log(`Service ${uuid.slice(0, 8)} didn't answer (${e.message})`);
      }
      try { notify.removeEventListener("characteristicvaluechanged", this._onValue); await notify.stopNotifications(); } catch {}
      this.rx = this.tx = null;
    }
    throw new ElmError("Connected, but this adapter's data channel wasn't recognized. Copy the log and send it to Claude.", "channel");
  }

  disconnect() {
    this.userDisconnect = true;
    if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
  }

  _handleDisconnect() {
    if (this.rx) { try { this.rx.removeEventListener("characteristicvaluechanged", this._onValue); } catch {} }
    this.tx = null;
    this.buf = "";
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.reject(new ElmError("Adapter disconnected", "disconnected")); }
    if (this.onDisconnect) this.onDisconnect(this.userDisconnect);
  }

  // Unexpected drop (bumped plug, phone moved away): one quiet reconnect attempt.
  async reconnect() {
    if (!this.device) throw new ElmError("No adapter to reconnect to", "none");
    const server = await this._gattConnect();
    await this._findChannel(server);
    await this.init();
  }

  _onData(dv) {
    this.buf += new TextDecoder().decode(dv);
    const at = this.buf.indexOf(">");
    if (at !== -1 && this.waiter) {
      const out = this.buf.slice(0, at);
      this.buf = this.buf.slice(at + 1);
      const w = this.waiter; this.waiter = null;
      w.resolve(out);
    }
  }

  async _write(str) {
    if (!this.tx) throw new ElmError("Adapter disconnected", "disconnected");
    const bytes = new TextEncoder().encode(str);
    for (let i = 0; i < bytes.length; i += 20) {
      const chunk = bytes.slice(i, i + 20);
      if (this.tx.properties.writeWithoutResponse && this.tx.writeValueWithoutResponse) await this.tx.writeValueWithoutResponse(chunk);
      else if (this.tx.writeValueWithResponse) await this.tx.writeValueWithResponse(chunk);
      else await this.tx.writeValue(chunk);
    }
  }

  // Send one command and wait for the ">" prompt. Commands are queued so they never overlap.
  // On timeout, a bare CR interrupts the adapter so the next command starts clean.
  send(cmd, timeoutMs = 5000) {
    const run = async () => {
      this.buf = "";
      const reply = new Promise((resolve, reject) => {
        const t = setTimeout(() => { this.waiter = null; reject(new ElmError(`No reply to ${cmd}`, "timeout")); }, timeoutMs);
        this.waiter = {
          resolve: (v) => { clearTimeout(t); resolve(v); },
          reject: (e) => { clearTimeout(t); reject(e); },
        };
      });
      this.log(`→ ${cmd}`);
      try {
        await this._write(cmd + "\r");
        const out = await reply;
        const clean = out.replace(new RegExp("^\\s*" + cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), ""); // drop echo
        this.log(`← ${clean.replace(/[\r\n]+/g, " ").trim()}`);
        return clean;
      } catch (e) {
        this.log(`✕ ${cmd}: ${e.message}`);
        if (e.code === "timeout" && this.tx) {
          try { await this._write("\r"); await sleep(300); } catch {}
          this.buf = "";
        }
        throw e;
      }
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  // Retry once on transient bus errors (BUS BUSY, BUFFER FULL, STOPPED, timeouts).
  async query(cmd, timeoutMs = 5000) {
    try {
      const r = await this.send(cmd, timeoutMs);
      if (/BUS BUSY|BUFFER FULL|STOPPED|CAN ERROR/.test(r.toUpperCase())) throw new ElmError(r.trim(), "bus");
      return r;
    } catch (e) {
      if (e.code === "disconnected") throw e;
      await sleep(250);
      return this.send(cmd, timeoutMs);
    }
  }

  async init() {
    try { await this.send("ATZ", 4000); } catch { await sleep(500); await this.send("ATZ", 4000); }
    await sleep(300);
    for (const c of ["ATE0", "ATL0", "ATS0", "ATH0", "ATAT1", "ATST96"]) await this.send(c);

    // The IS250 uses CAN 11-bit/500k (protocol 6). Try it directly — much faster than auto-search.
    let ok = false;
    for (const proto of ["ATSP6", "ATSP0"]) {
      await this.send(proto);
      try {
        const r = await this.send("0100", proto === "ATSP0" ? 20000 : 6000);
        if (/4100/.test(r.replace(/\s/g, ""))) { ok = true; break; }
      } catch (e) {
        if (e.code === "disconnected") throw e;
      }
      this.log(`${proto} didn't get an answer from the car`);
    }
    if (!ok) throw new ElmError("Adapter is on, but the car isn't answering. Turn the key to ON (or start the engine), then try again.", "nocar");

    const dp = (await this.send("ATDPN")).replace(/[^0-9A-F]/gi, "").toUpperCase().replace(/^A/, "");
    this.isCan = ["6", "7", "8", "9", "A"].includes(dp[0]);
    this.protocol = dp;
    this.log(`Protocol ${dp} (${this.isCan ? "CAN" : "older"})`);
  }

  async readPid(pid, mode = "01") {
    try { return decodePid(await this.query(mode + pid + (mode === "02" ? "00" : ""), 3000), mode, pid); }
    catch (e) { if (e.code === "disconnected") throw e; return null; }
  }

  async scan() {
    const statusRaw = await this.query("0101");
    const stored = parseDtcs(await this.query("03", 8000), "43", this.isCan);
    const pending = parseDtcs(await this.query("07", 8000), "47", this.isCan);
    let permanent = [];
    try { permanent = parseDtcs(await this.send("0A", 8000), "4A", this.isCan); } catch (e) { if (e.code === "disconnected") throw e; }

    const drive = { warmups: await this.readPid("30"), miles: await this.readPid("31"), milMiles: await this.readPid("21") };
    const rpm = await this.readPid("0C");

    let voltage = null;
    try { voltage = parseAtrv(await this.send("ATRV", 2000)); } catch (e) { if (e.code === "disconnected") throw e; }
    if (voltage == null) voltage = await this.readPid("42");

    // Freeze frame: the engine conditions when the stored code was set
    let freeze = null;
    if (stored.length) {
      const f = {};
      for (const pid of ["05", "0C", "0D", "04", "06", "07", "08", "09"]) {
        const v = await this.readPid(pid, "02");
        if (v != null) f[pid] = v;
      }
      if (Object.keys(f).length) freeze = f;
    }

    if (!this.vin) {
      try { this.vin = parseVin(await this.send("0902", 5000)); } catch (e) { if (e.code === "disconnected") throw e; }
    }

    return { status: parseStatus(statusRaw), codes: { stored, pending, permanent }, drive, rpm, voltage, freeze, vin: this.vin || null, at: Date.now() };
  }

  async live() {
    const out = {};
    for (const pid of ["0C", "05", "0D", "06", "07", "08", "09", "10", "0F"]) {
      const v = await this.readPid(pid);
      if (v != null) out[pid] = v;
    }
    return out;
  }

  async clear() {
    const r = (await this.send("04", 8000)).replace(/\s/g, "").toUpperCase();
    if (/7F04/.test(r)) throw new ElmError("The car refused to clear codes. Turn the engine OFF (key still ON) and try again.", "refused");
    return /44/.test(r);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

if (typeof module !== "undefined") {
  module.exports = { elmMessages, parseDtcs, parseStatus, decodeDtc, smogVerdict, decodePid, parseVin, parseAtrv, PIDS };
}
