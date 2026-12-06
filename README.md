# IS250 Scanner

A simple OBD2 code reader for a 2007 Lexus IS250. Runs in the browser and talks to a Bluetooth LE ELM327 adapter (tested target: Vgate iCar Pro BLE 4.0).

- Plain-English trouble codes with causes ranked in the order worth checking
- California smog readiness check (check engine light + readiness monitors)
- Clear codes, with a warning about readiness reset
- Demo mode with sample data

## Use on iPhone
iPhone browsers (Safari, Chrome) can't use Bluetooth. Open the page in **Bluefy** (free in the App Store).

1. Plug the adapter into the OBD2 port (under the dash, driver's side).
2. Turn the key to ON (or start the engine).
3. Open the app in Bluefy → **Connect to adapter** → pick it from the list (usually `IOS-Vlink`).

## Files
- `index.html` – layout and styles
- `app.js` – UI logic
- `obd.js` – Bluetooth transport + OBD2 parsing
- `codes.js` – trouble code library

Codes point to likely causes, not guaranteed fixes. Confirm before buying parts.
