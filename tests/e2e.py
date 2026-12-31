import json, sys
from playwright.sync_api import sync_playwright
import os
HERE = os.path.dirname(os.path.abspath(__file__))
SIM = open(os.path.join(HERE, 'sim.js')).read()
URL = 'file://' + os.path.join(os.path.dirname(HERE), 'index.html')
OUT = os.environ.get('SHOT_DIR', '/tmp')
results = []
def check(name, cond, extra=''):
    results.append((name, bool(cond))); print(('PASS ' if cond else 'FAIL ') + name, extra)

def page_with(p, init=None):
    b = p.chromium.launch()
    pg = b.new_page(viewport={'width': 412, 'height': 915}, device_scale_factor=2)
    errs = []; pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.add_init_script(f"window.__SIM_INIT = {json.dumps(init or {})};" + SIM)
    pg.on('dialog', lambda d: d.accept())
    pg.goto(URL)
    return b, pg, errs

with sync_playwright() as p:
    # 1. Normal connect + scan
    b, pg, errs = page_with(p)
    pg.click('#connectBtn')
    pg.wait_for_selector('#verdict .big', timeout=15000)
    v = pg.inner_text('#verdict .big'); codes = pg.inner_text('#codes'); veh = pg.inner_text('#vehicle')
    check('scan verdict fail', 'FAIL' in v, v)
    check('stored codes', 'P0171' in codes and 'P0174' in codes)
    check('pending code', 'P0420' in codes)
    check('freeze frame', 'freeze frame' in codes.lower() and '248°F' in codes and '812 rpm' in codes, '')
    check('VIN decoded', 'JTHBK262X72012345' in veh, veh.replace('\n', ' | '))
    check('battery', '14.1 V' in veh and 'charging OK' in veh)
    check('drive since cleared', '60' in veh and '14' in veh)
    check('used fast CAN path', pg.evaluate("__SIM.log.includes('ATSP6') && !__SIM.log.includes('ATSP0')"))
    check('picker filtered', pg.evaluate("!!__SIM.lastOpts.filters"))
    check('history saved', 'P0171' in pg.inner_text('#history'))
    check('connected UI', pg.is_visible('#scanBtn') and not pg.is_visible('#connectBtn') and not pg.is_visible('#showAll'))
    pg.screenshot(path=os.path.join(OUT, 'e2e-scan.png'), full_page=True)
    # live
    pg.click('#liveBtn'); pg.wait_for_selector('#live .tile', timeout=8000); pg.wait_for_timeout(1500)
    live = pg.inner_text('#live')
    check('live data', '750' in live and '189' in live, live.replace('\n', ' '))
    check('trim hint', 'high' in pg.inner_text('#liveHint'))
    pg.screenshot(path=os.path.join(OUT, 'e2e-live.png'))
    pg.click('#liveBtn'); pg.wait_for_timeout(700)
    check('live stopped', not pg.is_visible('#liveCard'))
    # share (no navigator.share in headless → clipboard path; just ensure no crash)
    pg.context.grant_permissions(['clipboard-read', 'clipboard-write'])
    pg.click('#shareBtn'); pg.wait_for_timeout(300)
    # clear
    pg.click('#clearBtn'); pg.wait_for_function("document.getElementById('status').textContent.includes('cleared')", timeout=15000)
    v2 = pg.inner_text('#verdict .big')
    check('clear → not ready', 'Not ready' in v2, v2)
    check('codes gone', 'No trouble codes' in pg.inner_text('#codes'))
    check('no page errors (main)', not errs, errs)
    b.close()

    # 2. Dead primary channel → falls back to second service
    b, pg, errs = page_with(p, {'deadPrimary': True})
    pg.click('#connectBtn'); pg.wait_for_selector('#verdict .big', timeout=20000)
    check('channel fallback', 'fff0' in pg.text_content('#log'))
    b.close()

    # 3. Drop mid-session → auto reconnect
    b, pg, errs = page_with(p, {'dropAfter': 20})
    pg.click('#connectBtn')
    pg.wait_for_function("document.getElementById('log').textContent.includes('Reconnected') && document.getElementById('status').textContent.startsWith('Scanned')", timeout=25000)
    st = pg.inner_text('#status')
    if 'Reconnected' not in pg.text_content('#log'): print(pg.text_content('#log')[-2500:])
    check('auto reconnect + rescan', 'Connection lost' in pg.text_content('#log') and 'P0171' in pg.inner_text('#codes'), st)
    pg.click('#scanBtn'); pg.wait_for_function("document.getElementById('status').textContent.startsWith('Scanned')", timeout=15000)
    check('scan after reconnect', True)
    check('no page errors (drop)', not errs, errs)
    b.close()

    # 4. Car not answering
    b, pg, errs = page_with(p, {'noCar': True})
    pg.click('#connectBtn'); pg.wait_for_function("document.getElementById('status').classList.contains('err')", timeout=40000)
    st = pg.inner_text('#status')
    check('no-car message', 'key to ON' in st, st)
    check('back to connect', pg.is_visible('#connectBtn'))
    b.close()

    # 5. User cancels picker
    b, pg, errs = page_with(p, {'cancel': True})
    pg.click('#connectBtn'); pg.wait_for_timeout(500)
    st = pg.inner_text('#status'); check('cancel message', 'Show all devices' in st, st)
    b.close()

    # 6. Demo still works
    b, pg, errs = page_with(p)
    pg.click('#demoBtn'); pg.wait_for_selector('#verdict .big')
    check('demo', 'FAIL' in pg.inner_text('#verdict'))
    check('demo not saved to history', not pg.is_visible('#historyCard'))
    b.close()

print(f"\n{sum(r for _, r in results)}/{len(results)} passed")
sys.exit(0 if all(r for _, r in results) else 1)
