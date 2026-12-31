// Fake Web Bluetooth + ELM327 behaving like a Vgate iCar Pro BLE on a CAN-bus IS250.
(() => {
  const SIM = (window.__SIM = Object.assign({ cleared: false, deadPrimary: false, noCar: false, cancel: false, dropAfter: 0, log: [] }, window.__SIM_INIT || {}));
  const hex = (s) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").toUpperCase();
  const vinHex = hex("JTHBK262X72012345");
  const vinMsg = "4902" + "01" + vinHex; // 20 bytes
  const vinFrames = `014\r0:${vinMsg.slice(0, 12)}\r1:${vinMsg.slice(12, 26)}\r2:${vinMsg.slice(26, 40)}`;
  let proto = "0", headers = false, filter = null;
  // Engine (7E8) answers everything; transmission (7E9) answers a few things.
  const ENG = () => {
    const c = SIM.cleared;
    return {
      "0100": "4100BE3FB813", "0120": "4120A005B011", "0140": "4140FED00400", "0160": "416000000000",
      "0101": c ? "410100776565" : "410182076104",
      "0103": "41030200",
      "03": c ? "4300" : "430201710174",
      "07": c ? "4700" : "47010420",
      "0A": "4A00",
      "0130": c ? "413000" : "41300E", "0131": c ? "41310000" : "41310060", "0121": c ? "41210000" : "41210029",
      "010C": "410C0BB8", "0105": "41057F", "010D": "410D00", "0106": "41068C", "0107": "410791", "0108": "41088A", "0109": "41098F",
      "0110": "41100136", "010F": "410F38", "0111": "41112A", "010E": "410E8C", "0104": "41043D",
      "0115": "41155AFF", "0119": "411962FF", "0134": "41348000 7F80".replace(" ", ""), "0138": "41388148 7F00".replace(" ", ""),
      "0144": "41448000", "013C": "413C1964", "013E": "413E18F0", "012E": "412E00", "012F": "412F8C", "0142": "41423A98",
      "020500": "420500A0", "020C00": "420C000CB0", "020D00": "420D0000", "020400": "4204003D",
      "020600": "42060088", "020700": "42070092", "020800": "42080086", "020900": "42090090",
      "0902": vinFrames,
      "0600": "4600C0000001", "0620": "4620C0000001", "0640": "464000000001", "0660": "466000000001", "0680": "468000000001", "06A0": "46A07E000000",
      "0601": "4601010A01F40000 0384".replace(" ", ""), "0602": "4602010A00960000 0384".replace(" ", ""),
      "0621": "462180010050 00000100".replace(" ", ""), "0622": "4622800100E0 00000100".replace(" ", ""),
      ...Object.fromEntries([2, 3, 4, 5, 6, 7].map((n) => {
        const mid = "A" + n, cur = n === 4 ? "0012" : n === 6 ? "0003" : "0000", avg = n === 4 ? "0007" : "0000";
        return ["06" + mid, `46${mid}0B24${avg}0000FFFF${mid}0C24${cur}0000FFFF`];
      })),
      "04": "44",
    };
  };
  const TCM = { "0100": "410018000000", "0101": "410100040000", "03": "4300", "07": "4700", "0A": "4A00" };
  function single(cmd) {
    const eng = ENG()[cmd], tcm = TCM[cmd];
    const lines = [];
    if (eng && (!filter || filter === "7E8")) lines.push(["7E8", eng]);
    if (tcm && (!filter || filter === "7E9")) lines.push(["7E9", tcm]);
    return lines;
  }
  function reply(cmd) {
    cmd = cmd.trim().toUpperCase().replace(/\s/g, "");
    if (cmd === "ATZ") { headers = false; filter = null; return "\r\rELM327 v2.2"; }
    if (cmd === "ATI") return "ELM327 v2.2";
    if (cmd === "ATRV") return "14.1V";
    if (cmd.startsWith("ATSP")) { proto = cmd.slice(4); return "OK"; }
    if (cmd === "ATDPN") return proto === "0" ? "A6" : "6";
    if (cmd === "ATH1") { headers = true; return "OK"; }
    if (cmd === "ATH0") { headers = false; return "OK"; }
    if (cmd.startsWith("ATCRA")) { filter = cmd.slice(5) || null; return "OK"; }
    if (cmd === "ATAR") { filter = null; return "OK"; }
    if (cmd.startsWith("AT")) return "OK";
    if (SIM.noCar) return proto === "0" ? "SEARCHING...\rUNABLE TO CONNECT" : "CAN ERROR";
    if (cmd === "04") SIM.cleared = true;
    // Optional response-count digit at the end (odd-length mode 01 request)
    if (/^01[0-9A-F]+$/.test(cmd) && cmd.length % 2 === 1) { if (SIM.noSuffix) return "?"; cmd = cmd.slice(0, -1); }
    // Multi-PID mode 01 request
    if (/^01([0-9A-F]{2}){2,6}$/.test(cmd)) {
      if (SIM.noMulti) return "NO DATA";
      const pids = cmd.slice(2).match(/../g);
      let data = "41";
      for (const p of pids) { const r = ENG()["01" + p]; if (r) data += r.slice(2); }
      return data.length > 2 ? data : "NO DATA";
    }
    if (cmd === "0902") return ENG()["0902"];
    const lines = single(cmd);
    if (!lines.length) return "NO DATA";
    return lines.map(([h, d]) => (headers ? h + (d.length / 2).toString(16).toUpperCase().padStart(2, "0") + d : d)).join("\r");
  }

  function makeChar(svc, answers) {
    const listeners = [];
    let inbuf = "";
    const ch = {
      service: svc,
      properties: { notify: true, write: true, writeWithoutResponse: true, indicate: false },
      startNotifications: async () => ch, stopNotifications: async () => ch,
      addEventListener: (t, f) => t === "characteristicvaluechanged" && listeners.push(f),
      removeEventListener: (t, f) => { const i = listeners.indexOf(f); if (i >= 0) listeners.splice(i, 1); },
      writeValueWithoutResponse: async (chunk) => {
        if (!device.gatt.connected) throw new DOMException("GATT Server is disconnected", "NetworkError");
        inbuf += new TextDecoder().decode(chunk);
        let i;
        while ((i = inbuf.indexOf("\r")) !== -1) {
          const cmd = inbuf.slice(0, i); inbuf = inbuf.slice(i + 1);
          if (!cmd.trim()) continue;
          SIM.log.push(cmd);
          if (!answers) continue; // dead channel: swallow everything
          const out = reply(cmd) + "\r\r>";
          const bytes = new TextEncoder().encode(out);
          setTimeout(() => {
            for (let k = 0; k < bytes.length; k += 20) {
              const dv = new DataView(bytes.slice(k, k + 20).buffer);
              listeners.slice().forEach((f) => f({ target: { value: dv } }));
            }
            SIM.count = (SIM.count || 0) + 1;
            if (SIM.dropAfter && SIM.count === SIM.dropAfter) setTimeout(() => device._drop(), 10);
          }, SIM.latency || 15);
        }
      },
    };
    ch.writeValue = ch.writeValueWithoutResponse;
    return ch;
  }

  const services = {};
  const evts = [];
  const device = {
    id: "sim1", name: "IOS-Vlink",
    addEventListener: (t, f) => t === "gattserverdisconnected" && evts.push(f),
    _drop() { this.gatt.connected = false; evts.forEach((f) => f({})); },
    gatt: {
      connected: false,
      async connect() { await new Promise((r) => setTimeout(r, 20)); this.connected = true; return this; },
      disconnect() { if (this.connected) { this.connected = false; evts.forEach((f) => f({})); } },
      async getPrimaryService(uuid) {
        if (!this.connected) throw new DOMException("disconnected", "NetworkError");
        if (uuid === "e7810a71-73ae-499d-8c15-faa9aef0c3f2" || uuid === "0000fff0-0000-1000-8000-00805f9b34fb") {
          if (!services[uuid]) {
            const answers = uuid.startsWith("e781") ? !SIM.deadPrimary : SIM.deadPrimary;
            const svc = { uuid };
            const ch = makeChar(svc, answers);
            svc.getCharacteristics = async () => [ch];
            services[uuid] = svc;
          }
          return services[uuid];
        }
        throw new DOMException("No Services matching UUID found", "NotFoundError");
      },
    },
  };
  device.gatt.device = device;
  Object.defineProperty(navigator, "bluetooth", {
    value: {
      getAvailability: async () => true,
      requestDevice: async (opts) => {
        SIM.lastOpts = opts;
        if (SIM.cancel) throw new DOMException("User cancelled the requestDevice() chooser.", "NotFoundError");
        return device;
      },
    },
  });
})();
