# IS250 Scanner

A simple OBD2 code reader for a 2007 Lexus IS250. Runs in the browser and talks to a Bluetooth LE ELM327 adapter (tested target: Vgate iCar Pro BLE 4.0).

- Plain-English trouble codes with causes ranked in the order worth checking
- California smog readiness check (check engine light + readiness monitors)
- Clear codes, with a warning about readiness reset
- Demo mode with sample data

## Use on Android (Galaxy S26+)
Works in **Chrome** on Android, no extra apps needed. Samsung Internet may not support Bluetooth, so use Chrome.

1. Turn on Bluetooth. Chrome needs the **Nearby devices** permission (Settings → Apps → Chrome → Permissions).
2. Plug the adapter into the OBD2 port (under the dash, driver's side) and turn the key to ON.
3. Open the app in Chrome → **Connect to adapter** → pick it from the list (`IOS-Vlink`, `Android-Vlink` or `V-LINK`).
4. Tap **Install app on home screen** (or Chrome menu → *Add to Home screen*). It then opens full-screen and works offline.

Don't pair the adapter in Android's Bluetooth settings. Chrome connects to it directly.

## Files
- `index.html` – layout and styles
- `app.js` – UI logic
- `obd.js` – Bluetooth transport + OBD2 parsing
- `codes.js` – trouble code library

Codes point to likely causes, not guaranteed fixes. Confirm before buying parts.
