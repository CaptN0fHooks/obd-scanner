# IS250 Scanner

A simple OBD2 code reader for a 2007 Lexus IS250. Runs in the browser and talks to a Bluetooth LE ELM327 adapter (tested target: Vgate iCar Pro BLE 4.0).

- Plain-English trouble codes (stored, pending, permanent) with causes ranked in the order worth checking
- Smog checklist (pass/fail for every requirement) and a step-by-step repair plan: fixes in shop order with repair-guide links, code clearing, per-monitor drive cycles, verification and test prep
- California smog verdict + readiness monitors, with drive progress since codes were cleared
- Freeze frame (engine conditions when the light came on) with a fuel-trim read-out
- Live data: RPM, coolant, speed, fuel trims (both banks), MAF, intake temp
- VIN, battery/charging voltage check
- Share report (text it to a shop), scan history on the phone
- Clear codes, with a readiness-reset warning
- Self-test results (Mode 06): misfire counts per cylinder, catalyst and O2 test margins
- Module discovery with per-module code attribution, supported-sensor discovery (30+ sensors)
- Fast live data: batched multi-sensor requests + response-count polling, session recording to CSV
- Guided repair checklists and DIY difficulty for each code
- Connection hardening: filtered adapter picker, channel probing, fast CAN init, timeout recovery, auto-reconnect + rescan
- Installable, works offline; demo mode

## Use on Android (Galaxy S26+)
Works in **Chrome** on Android, no extra apps needed. Samsung Internet may not support Bluetooth, so use Chrome.

1. Turn on Bluetooth. Chrome needs the **Nearby devices** permission (Settings → Apps → Chrome → Permissions).
2. Plug the adapter into the OBD2 port (under the dash, driver's side) and turn the key to ON.
3. Open the app in Chrome → **Connect to adapter** → pick it from the list (`IOS-Vlink`, `Android-Vlink` or `V-LINK`).
4. Tap **Install app on home screen** (or Chrome menu → *Add to Home screen*). It then opens full-screen and works offline.

Don't pair the adapter in Android's Bluetooth settings. Chrome connects to it directly.

## Tests
- `node tests/unit.js` – parser/decoder unit tests
- `python3 tests/e2e.py` – full end-to-end run in headless Chromium (Playwright) against `tests/sim.js`, a simulated Vgate iCar Pro BLE on a CAN-bus IS250: connect, scan, live data, clear, channel fallback, dropped connection, car not answering, cancelled picker, demo

## Files
- `index.html` – layout and styles
- `app.js` – UI logic
- `obd.js` – Bluetooth transport + OBD2 parsing
- `codes.js` – trouble code library
- `smogplan.js` – smog checklist + repair plan builder
- `sw.js`, `manifest.json` – offline + install
- `fonts/` – Barlow (SIL Open Font License), self-hosted for offline use

Codes point to likely causes, not guaranteed fixes. Confirm before buying parts.
