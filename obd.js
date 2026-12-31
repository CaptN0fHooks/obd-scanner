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
  "0E": { label: "Timing advance", unit: "°", dec: (b) => Math.round((b[0] / 2 - 64) * 10) / 10 },
  "11": { label: "Throttle position", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
  "14": { label: "O2 B1 sensor 1", unit: "V", dec: (b) => Math.round(b[0] / 200 * 1000) / 1000 },
  "15": { label: "Rear O2 B1 (after cat)", unit: "V", dec: (b) => Math.round(b[0] / 200 * 1000) / 1000 },
  "18": { label: "O2 B2 sensor 1", unit: "V", dec: (b) => Math.round(b[0] / 200 * 1000) / 1000 },
  "19": { label: "Rear O2 B2 (after cat)", unit: "V", dec: (b) => Math.round(b[0] / 200 * 1000) / 1000 },
  "1F": { label: "Engine run time", unit: "s", dec: (b) => b[0] * 256 + b[1] },
  "2E": { label: "EVAP purge command", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
  "2F": { label: "Fuel level", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
  "33": { label: "Barometric pressure", unit: "kPa", dec: (b) => b[0] },
  "34": { label: "Air-fuel ratio B1 (λ)", unit: "λ", dec: (b) => Math.round((b[0] * 256 + b[1]) * 2 / 65536 * 1000) / 1000 },
  "38": { label: "Air-fuel ratio B2 (λ)", unit: "λ", dec: (b) => Math.round((b[0] * 256 + b[1]) * 2 / 65536 * 1000) / 1000 },
  "3C": { label: "Catalyst temp B1", unit: "°F", dec: (b) => cToF((b[0] * 256 + b[1]) / 10 - 40) },
  "3E": { label: "Catalyst temp B2", unit: "°F", dec: (b) => cToF((b[0] * 256 + b[1]) / 10 - 40) },
  "44": { label: "Commanded λ", unit: "λ", dec: (b) => Math.round((b[0] * 256 + b[1]) * 2 / 65536 * 1000) / 1000 },
  "45": { label: "Relative throttle", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
  "46": { label: "Outside air temp", unit: "°F", dec: (b) => cToF(b[0] - 40) },
  "49": { label: "Gas pedal position", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
  "4C": { label: "Commanded throttle", unit: "%", dec: (b) => Math.round(b[0] * 100 / 255) },
};

// Reply length (data bytes) per PID — needed to split multi-PID replies.
const PID_LEN = { "03": 2, "04": 1, "05": 1, "06": 1, "07": 1, "08": 1, "09": 1, "0C": 2, "0D": 1, "0E": 1, "0F": 1, "10": 2, "11": 1,
  "14": 2, "15": 2, "18": 2, "19": 2, "1F": 2, "21": 2, "2E": 1, "2F": 1, "30": 1, "31": 2, "33": 1, "34": 4, "38": 4, "3C": 2, "3E": 2,
  "42": 2, "44": 2, "45": 1, "46": 1, "49": 1, "4C": 1 };

// Fuel system status (PID 03) as words
function fuelLoop(raw) {
  const b = pidBytes(raw, "01", "03");
  if (!b) return null;
  return ({ 1: "Open loop (warming up)", 2: "Closed loop", 4: "Open loop (load/decel)", 8: "Open loop (fault)", 16: "Closed loop (sensor fault)" })[b[0]] || null;
}

// Bitmask replies to 0100/0120/0140… and 0600/0620… → list of supported ids
function parseSupport(raw, head, base) {
  for (const msg of elmMessages(raw)) {
    if (msg.indexOf(head) !== 0 || msg.length < head.length + 8) continue;
    const bits = parseInt(msg.substr(head.length, 8), 16) >>> 0;
    const out = [];
    for (let i = 0; i < 32; i++) if (bits & (1 << (31 - i))) out.push((base + i + 1).toString(16).toUpperCase().padStart(2, "0"));
    return out;
  }
  return [];
}

// Multi-PID reply ("41 0C xx xx 0D xx …") → { pid: bytes }. Returns null if it can't be split exactly.
function splitMulti(raw, pids) {
  if (isElmError(raw)) return null;
  const want = new Set(pids);
  const out = {};
  for (const msg of elmMessages(raw)) {
    if (msg.indexOf("41") !== 0) continue;
    let i = 2;
    while (i + 2 <= msg.length) {
      const pid = msg.substr(i, 2), len = PID_LEN[pid];
      if (!len || !want.has(pid)) return Object.keys(out).length ? out : null;
      const hex = msg.substr(i + 2, len * 2);
      if (hex.length < len * 2) return null;
      out[pid] = hex.match(/../g).map((h) => parseInt(h, 16));
      i += 2 + len * 2;
    }
  }
  return Object.keys(out).length ? out : null;
}

// ---------- Mode 06: on-board monitor test results ----------
const MID_NAMES = {
  "01": "O2 sensor B1 S1", "02": "O2 sensor B1 S2", "03": "O2 sensor B1 S3", "05": "O2 sensor B2 S1", "06": "O2 sensor B2 S2", "07": "O2 sensor B2 S3",
  "21": "Catalyst bank 1", "22": "Catalyst bank 2", "31": "EGR / VVT bank 1", "32": "EGR / VVT bank 2", "35": "VVT bank 1", "36": "VVT bank 2",
  "39": "EVAP cap off", "3A": "EVAP 0.090\" leak", "3B": "EVAP 0.040\" leak", "3C": "EVAP 0.020\" leak", "3D": "EVAP purge flow",
  "41": "O2 heater B1 S1", "42": "O2 heater B1 S2", "45": "O2 heater B2 S1", "46": "O2 heater B2 S2",
  "61": "Heated catalyst B1", "71": "Secondary air", "81": "Fuel system B1", "82": "Fuel system B2",
  "A1": "Misfire, all cylinders", "A2": "Cylinder 1", "A3": "Cylinder 2", "A4": "Cylinder 3", "A5": "Cylinder 4", "A6": "Cylinder 5", "A7": "Cylinder 6",
};
function parseMode06(raw) {
  if (isElmError(raw)) return [];
  const tests = [];
  for (const msg of elmMessages(raw)) {
    if (msg.indexOf("46") !== 0) continue;
    const d = msg.slice(2);
    for (let i = 0; i + 18 <= d.length; i += 18) {
      const r = d.substr(i, 18).match(/../g).map((h) => parseInt(h, 16));
      const signed = r[2] >= 0x80;
      const word = (hi, lo) => { const w = hi * 256 + lo; return signed && w > 32767 ? w - 65536 : w; };
      const t = { mid: d.substr(i, 2), tid: d.substr(i + 2, 2), uas: r[2], value: word(r[3], r[4]), min: word(r[5], r[6]), max: word(r[7], r[8]) };
      t.pass = t.value >= t.min && t.value <= t.max;
      const span = t.max - t.min;
      // How far the value sits from the nearer limit, as a share of the allowed range
      t.margin = span > 0 ? Math.round((Math.min(t.value - t.min, t.max - t.value) / span) * 100) : null;
      tests.push(t);
    }
  }
  return tests;
}
// Pull per-cylinder misfire counts out of Mode 06 results (TID 0B = 10-cycle average, 0C = current/last cycle)
function misfireCounts(tests) {
  const cyl = [];
  for (let n = 1; n <= 6; n++) {
    const mid = "A" + (n + 1);
    const cur = tests.find((t) => t.mid === mid && t.tid === "0C"), avg = tests.find((t) => t.mid === mid && t.tid === "0B");
    if (cur || avg) cyl.push({ cyl: n, current: cur ? cur.value : null, average: avg ? avg.value : null });
  }
  return cyl;
}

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
    this.samples = []; // last 20 replies: { ms, ok }
    this.onLink = null;
  }

  // Link quality from what we can actually measure: reply time and dropped requests.
  _sample(ms, ok) {
    this.samples.push({ ms, ok });
    if (this.samples.length > 20) this.samples.shift();
    if (this.onLink) { try { this.onLink(this.linkStats()); } catch {} }
  }
  linkStats() {
    const s = this.samples;
    if (!s.length) return { bars: 0, ms: null, drops: 0, n: 0, word: "No data" };
    const okMs = s.filter((x) => x.ok).map((x) => x.ms).sort((a, b) => a - b);
    const ms = okMs.length ? okMs[Math.floor(okMs.length / 2)] : null;
    const drops = s.filter((x) => !x.ok).length, rate = drops / s.length;
    let bars = ms == null ? 1 : ms < 150 ? 4 : ms < 300 ? 3 : ms < 600 ? 2 : 1;
    if (rate > 0.25) bars = 1; else if (rate > 0.1) bars = Math.min(bars, 2);
    return { bars, ms, drops, n: s.length, word: ["No link", "Weak", "Fair", "Good", "Strong"][bars] };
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
      const t0 = performance.now();
      // Resets and protocol searches are slow by design; they'd skew the link reading.
      const measure = cmd !== "ATZ" && timeoutMs <= 6000;
      try {
        await this._write(cmd + "\r");
        const out = await reply;
        if (measure) this._sample(Math.round(performance.now() - t0), true);
        const clean = out.replace(new RegExp("^\\s*" + cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), ""); // drop echo
        this.log(`← ${clean.replace(/[\r\n]+/g, " ").trim()}`);
        return clean;
      } catch (e) {
        this.log(`✕ ${cmd}: ${e.message}`);
        if (measure && e.code !== "disconnected") this._sample(timeoutMs, false);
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

  // ---- Capability discovery (run once per connection) ----
  async discover() {
    const caps = { pids: new Set(), mids: [], ecus: [] };
    // Which computers answer? Headers on for one request.
    try {
      await this.send("ATH1");
      const r = await this.query("0100", 4000);
      for (const line of String(r).toUpperCase().split(/[\r\n]+/)) {
        const m = line.replace(/\s/g, "").match(/^(7E[8-F]|18DAF1[0-9A-F]{2})/);
        if (m && !caps.ecus.includes(m[1])) caps.ecus.push(m[1]);
      }
    } catch (e) { if (e.code === "disconnected") throw e; }
    finally { try { await this.send("ATH0"); } catch {} }
    // Supported PIDs, 01–60, following each block's "next block supported" bit
    for (const base of ["00", "20", "40", "60"]) {
      let list = [];
      try { list = parseSupport(await this.query("01" + base, 3000), "41" + base, parseInt(base, 16)); } catch (e) { if (e.code === "disconnected") throw e; }
      list.forEach((p) => caps.pids.add(p));
      const next = (parseInt(base, 16) + 0x20).toString(16).toUpperCase().padStart(2, "0");
      if (!list.includes(next)) break;
    }
    // Supported Mode 06 monitor IDs
    for (const base of ["00", "20", "40", "60", "80", "A0"]) {
      let list = [];
      try { list = parseSupport(await this.send("06" + base, 3000), "46" + base, parseInt(base, 16)); } catch (e) { if (e.code === "disconnected") throw e; }
      caps.mids.push(...list.filter((m) => parseInt(m, 16) % 0x20 !== 0));
      const next = (parseInt(base, 16) + 0x20).toString(16).toUpperCase().padStart(2, "0");
      if (!list.includes(next)) break;
    }
    // Fast polling: "0100 1" asks the adapter to stop waiting after the first answer.
    try { this.countSuffix = /4100/.test((await this.send("01001", 2000)).replace(/\s/g, "")); } catch { this.countSuffix = false; }
    this.multiPid = this.isCan; // verified on first live read, falls back automatically
    this.caps = caps;
    this.log(`Found ${caps.ecus.length || "?"} module(s), ${caps.pids.size} sensors, ${caps.mids.length} self-tests. Fast polling ${this.countSuffix ? "on" : "off"}.`);
    return caps;
  }

  async readPid(pid, mode = "01") {
    try { return decodePid(await this.query(mode + pid + (mode === "02" ? "00" : ""), 3000), mode, pid); }
    catch (e) { if (e.code === "disconnected") throw e; return null; }
  }

  async scan(onStep) {
    const step = (n) => { try { onStep && onStep(n); } catch {} };
    step(1);
    const statusRaw = await this.query("0101");
    const stored = parseDtcs(await this.query("03", 8000), "43", this.isCan);
    const pending = parseDtcs(await this.query("07", 8000), "47", this.isCan);
    let permanent = [];
    try { permanent = parseDtcs(await this.send("0A", 8000), "4A", this.isCan); } catch (e) { if (e.code === "disconnected") throw e; }

    // Which module set each code (only when more than one module answers)
    const source = {};
    const ecus = (this.caps && this.caps.ecus) || [];
    if (ecus.length > 1 && /^7E/.test(ecus[0])) {
      try {
        for (const ecu of ecus) {
          await this.send("ATCRA" + ecu);
          const mine = [...parseDtcs(await this.send("03", 5000), "43", this.isCan), ...parseDtcs(await this.send("07", 5000), "47", this.isCan)];
          mine.forEach((c) => (source[c] = ecu));
        }
      } catch (e) { if (e.code === "disconnected") throw e; }
      finally { try { await this.send("ATAR"); } catch {} }
    }

    step(2);
    const drive = { warmups: await this.readPid("30"), miles: await this.readPid("31"), milMiles: await this.readPid("21") };
    const rpm = await this.readPid("0C");

    let voltage = null;
    try { voltage = parseAtrv(await this.send("ATRV", 2000)); } catch (e) { if (e.code === "disconnected") throw e; }
    if (voltage == null) voltage = await this.readPid("42");

    // Freeze frame: the engine conditions when the stored code was set
    step(3);
    let freeze = null;
    if (stored.length) {
      const f = {};
      for (const pid of ["05", "0C", "0D", "04", "06", "07", "08", "09"]) {
        const v = await this.readPid(pid, "02");
        if (v != null) f[pid] = v;
      }
      if (Object.keys(f).length) freeze = f;
    }

    step(4);
    let tests = [];
    const mids = (this.caps && this.caps.mids) || [];
    for (const mid of mids) {
      try { tests.push(...parseMode06(await this.send("06" + mid, 4000))); } catch (e) { if (e.code === "disconnected") throw e; }
    }
    let loop = null;
    try { loop = fuelLoop(await this.query("0103", 3000)); } catch (e) { if (e.code === "disconnected") throw e; }

    if (!this.vin) {
      try { this.vin = parseVin(await this.send("0902", 5000)); } catch (e) { if (e.code === "disconnected") throw e; }
    }

    return { status: parseStatus(statusRaw), codes: { stored, pending, permanent }, drive, rpm, voltage, freeze, vin: this.vin || null, at: Date.now(),
      source, ecus, tests, misfire: misfireCounts(tests), loop, sensors: this.caps ? this.caps.pids.size : null };
  }

  // Every live sensor the car supports, in the order the screen shows them
  livePids() {
    const order = ["0C", "05", "0D", "06", "07", "08", "09", "10", "0F", "11", "0E", "04", "14", "15", "18", "19", "34", "38", "44", "3C", "3E", "2E", "2F", "45", "49", "4C", "46", "33", "1F", "42"];
    const sup = this.caps && this.caps.pids.size ? this.caps.pids : null;
    return order.filter((p) => PIDS[p] && (!sup || sup.has(p)));
  }

  async live() {
    const pids = this.livePids();
    const out = {};
    const suffix = this.countSuffix ? "1" : "";
    if (this.multiPid) {
      for (let i = 0; i < pids.length; i += 6) {
        const group = pids.slice(i, i + 6);
        let got = null;
        try { got = splitMulti(await this.send("01" + group.join("") + suffix, 3000), group); }
        catch (e) { if (e.code === "disconnected") throw e; }
        if (!got || Object.keys(got).length < group.length) {
          if (i === 0 && !got) { this.multiPid = false; this.log("Multi-sensor requests not supported, switching to one at a time"); break; }
        }
        for (const p in got) { try { const v = PIDS[p].dec(got[p]); if (Number.isFinite(v)) out[p] = v; } catch {} }
      }
      if (this.multiPid) return out;
    }
    for (const pid of pids) {
      try {
        const v = decodePid(await this.send("01" + pid + suffix, 2000), "01", pid);
        if (v != null) out[pid] = v;
      } catch (e) { if (e.code === "disconnected") throw e; }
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
  module.exports = { elmMessages, parseDtcs, parseStatus, decodeDtc, smogVerdict, decodePid, parseVin, parseAtrv, PIDS,
    parseSupport, splitMulti, parseMode06, misfireCounts, fuelLoop };
}
