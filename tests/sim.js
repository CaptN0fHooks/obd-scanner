// Fake Web Bluetooth + ELM327 behaving like a Vgate iCar Pro BLE on a CAN-bus IS250.
(() => {
  const SIM = (window.__SIM = Object.assign({ cleared: false, deadPrimary: false, noCar: false, cancel: false, dropAfter: 0, log: [] }, window.__SIM_INIT || {}));
  const hex = (s) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").toUpperCase();
  const vinHex = hex("JTHBK262X72012345");
  const vinMsg = "4902" + "01" + vinHex; // 20 bytes
  const vinFrames = `014\r0:${vinMsg.slice(0, 12)}\r1:${vinMsg.slice(12, 26)}\r2:${vinMsg.slice(26, 40)}`;
  let proto = "0";
  function reply(cmd) {
    cmd = cmd.trim().toUpperCase().replace(/\s/g, "");
    if (cmd === "ATZ") return "\r\rELM327 v2.2";
    if (cmd === "ATI") return "ELM327 v2.2";
    if (cmd === "ATRV") return "14.1V";
    if (cmd.startsWith("ATSP")) { proto = cmd.slice(4); return "OK"; }
    if (cmd === "ATDPN") return proto === "0" ? "A6" : "6";
    if (cmd.startsWith("AT")) return "OK";
    if (SIM.noCar) return proto === "0" ? "SEARCHING...\rUNABLE TO CONNECT" : "CAN ERROR";
    const c = SIM.cleared;
    const map = {
      "0100": "4100BE3FA813",
      "0101": c ? "410100776565\r410100040000" : "410182076104\r410100040000",
      "03": c ? "4300\r4300" : "43020171017 4\r4300".replace(" ", ""),
      "07": c ? "4700" : "47010420",
      "0A": "4A00",
      "0130": c ? "413000" : "41300E",
      "0131": c ? "41310000" : "41310060",
      "0121": c ? "41210000" : "41210029",
      "010C": "410C0BB8", "0105": "41057F", "010D": "410D00",
      "0106": "41068C", "0107": "410791", "0108": "41088A", "0109": "41098F",
      "0110": "41100136", "010F": "410F38",
      "020500": "420500A0", "020C00": "420C000CB0", "020D00": "420D0000", "020400": "4204003D",
      "020600": "42060088", "020700": "42070092", "020800": "42080086", "020900": "42090090",
      "0902": vinFrames,

    };
    if (cmd === "04") { SIM.cleared = true; return "44"; }
    return map[cmd] ?? "NO DATA";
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
          }, 15);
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
