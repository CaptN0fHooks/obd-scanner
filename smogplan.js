// Smog checklist + repair plan, built from a scan result.
// Pure functions (no DOM) so they can be unit tested in Node.
// Order follows how a shop works a smog failure: root causes first, catalytic converter last,
// then clear codes, then drive cycles to set the readiness monitors, then verify.

const LINKS = {
  barObd: { label: "BAR: OBD smog test standards", url: "https://www.bar.ca.gov/Industry/PDTC" },
  barReadiness: { label: "BAR: new readiness monitor rules", url: "https://www.bar.ca.gov/arsc/newsletters/newsletter/fall-2025/new-obd-readiness-monitor-regulations-explained" },
  cap: { label: "State repair assistance (CAP)", url: "https://www.bar.ca.gov/cap/repair" },
  carbCats: { label: "CARB-approved catalytic converters", url: "https://ww2.arb.ca.gov/aftermarket-catalytic-converter-database" },
  referee: { label: "BAR Smog Check Referee", url: "https://www.asktheref.org" },
};
const yt = (q) => ({ label: "Repair videos", url: "https://www.youtube.com/results?search_query=" + encodeURIComponent("Lexus IS250 " + q) });
const web = (q) => ({ label: "Repair guides", url: "https://www.google.com/search?q=" + encodeURIComponent("2006-2013 Lexus IS250 " + q) });

const TIME = { easy: "Under an hour", moderate: "2 to 4 hours", shop: "Shop visit" };

// Repair priority: fix what causes other codes first.
function codePriority(code) {
  if (/^P03(0|5)/.test(code)) return 10;              // misfire / ignition
  if (/^P0(087|19[0-3])/.test(code)) return 20;        // fuel pressure
  if (/^P01(7[1-5]|0[0-3]|1[0-3])|^P21(1[1-9]|35)/.test(code)) return 30; // fuel trim, MAF/IAT, throttle
  if (/^P0(01|02)[0-9]/.test(code)) return 35;         // VVT / timing
  if (/^P032|^P033|^P034/.test(code)) return 40;       // knock, cam/crank sensors
  if (/^P0(03|05|13|15)|^P219/.test(code)) return 50;  // O2 / AF sensors + heaters
  if (/^P011|^P012/.test(code)) return 55;             // coolant temp / thermostat
  if (/^P04(4|5)|^P24/.test(code)) return 70;          // EVAP
  if (/^P04(20|30)/.test(code)) return 80;             // catalytic converter — last
  if (/^P07/.test(code)) return 90;                    // transmission
  return 60;
}

// Codes that usually share one root cause: one combined step.
const PAIRS = [
  ["P0171", "P0174", "Lean on both banks", "When both banks run lean, the cause is almost always shared: a dirty MAF sensor, low fuel pressure or a large vacuum leak (often the PCV hose). Don't replace bank-specific parts like O2 sensors for this."],
  ["P0172", "P0175", "Rich on both banks", "When both banks run rich, look at shared parts first: the MAF sensor, a stuck-open EVAP purge valve or high fuel pressure."],
  ["P0420", "P0430", "Both catalytic converters below efficiency", "Both converters failing together often points to an upstream cause (misfires, oil burning, fuel trim). Fix those first or a new converter will fail again."],
];

// Drive patterns that complete each monitor (typical Toyota/Lexus behavior).
const MONITOR_HOWTO = {
  "Catalytic converter": {
    time: "2 to 3 drives",
    why: "Checks that the converters still clean the exhaust. Needs a fully warm engine and steady cruising.",
    how: ["Drive at least 15 minutes of mixed city and highway driving so the engine and converters are fully warm.",
      "Then hold a steady 45 to 60 mph with light throttle for 5 to 10 minutes. Use cruise control if you can.",
      "Repeat over two or three separate trips. It often completes on the second or third."],
  },
  "Fuel vapor (EVAP)": {
    time: "3 to 7 nights",
    why: "Checks the fuel vapor system for leaks. On Lexus it runs by itself with the engine off, hours after you park, so it's usually the last monitor to set.",
    how: ["Keep the fuel level between 1/4 and 3/4 tank. The test won't run outside that range.",
      "Tighten the gas cap until it clicks, and don't refuel while you're waiting for this monitor.",
      "Drive at least 20 minutes so the engine is fully warm, then park and leave the car off for at least 5 to 6 hours (overnight is ideal).",
      "Repeat for several nights. EVAP commonly takes 3 to 7 overnight cycles.",
      "Scan each morning. Once it shows Ready, you're done."],
  },
  "Oxygen sensors": {
    time: "1 to 2 drives",
    why: "Checks how quickly the oxygen sensors respond. Needs steady cruising followed by coasting.",
    how: ["After the engine is warm, hold a steady 40 to 55 mph for at least 3 minutes.",
      "Then lift completely off the gas and coast down to about 25 mph without braking. Do this 3 to 4 times where it's safe."],
  },
  "Oxygen sensor heaters": {
    time: "1 to 2 cold starts",
    why: "Checks the heaters that warm the oxygen sensors. Runs right after a cold start.",
    how: ["Start the car after it has sat for at least 6 hours (a cold start).", "Let it idle for 2 minutes, then drive normally for 10 minutes or more. It usually sets within one or two cold starts."],
  },
  "EGR / VVT": {
    why: "Checks the variable valve timing system. Needs steady cruising with gentle speed changes.",
    how: ["After the engine is warm, cruise at 40 to 60 mph with gentle acceleration and deceleration for 10 minutes or more."],
  },
  "Heated catalyst": { why: "Checks catalyst warm-up.", how: ["Cold start, then drive normally for 15 minutes or more."] },
  "Secondary air": { why: "Checks the secondary air system.", how: ["Cold start after the car has sat 6+ hours, idle 1 to 2 minutes, then drive normally."] },
  "A/C refrigerant": { why: "Checks the A/C system.", how: ["Drive normally with the A/C on for 15 minutes or more."] },
};
const GENERIC_MONITOR = { why: "One of the car's emissions self-tests.", how: ["Drive normally with a mix of city and highway driving, plus a few overnight cold starts."] };

function buildSmogPlan(r) {
  const status = r.status || { mil: false, monitors: [] };
  const codes = r.codes || { stored: [], pending: [], permanent: [] };
  const mons = status.monitors || [];
  const notReady = mons.filter((m) => !m.ready);
  const anyCodes = codes.stored.length + codes.pending.length > 0;
  const misfires = (r.misfire || []).filter((c) => (c.current || 0) > 0);
  const tests = (r.tests || []).filter((t) => !/^A[1-7]$/.test(t.mid));
  const failingTests = tests.filter((t) => !t.pass);
  const closeTests = tests.filter((t) => t.pass && t.margin != null && t.margin < 15);
  const running = r.rpm > 300;
  const battWeak = r.voltage != null && (running ? r.voltage < 13.2 || r.voltage > 14.9 : r.voltage < 12.2);

  // ---------- Simple checklist ----------
  const checks = [
    { id: "mil", label: "Check engine light is off", state: status.mil ? "fail" : "pass",
      detail: status.mil ? "An automatic fail at any smog station." : "" },
    { id: "stored", label: "No stored trouble codes", state: codes.stored.length ? "fail" : "pass",
      detail: codes.stored.length ? codes.stored.join(", ") : "" },
    { id: "pending", label: "No pending trouble codes", state: codes.pending.length ? "warn" : "pass",
      detail: codes.pending.length ? `${codes.pending.join(", ")}: could turn the light on before your test` : "" },
    { id: "permanent", label: "No permanent codes", state: codes.permanent.length ? "warn" : "pass",
      detail: codes.permanent.length ? `${codes.permanent.join(", ")}: clears itself after the repair is confirmed` : "" },
    { id: "monitors", label: "All readiness monitors complete", state: notReady.length ? "fail" : mons.length ? "pass" : "warn",
      detail: notReady.length ? `${mons.length - notReady.length} of ${mons.length} ready. Not ready: ${notReady.map((m) => m.name).join(", ")}` : mons.length ? `${mons.length} of ${mons.length} ready` : "Not reported" },
  ];
  if (r.voltage != null) checks.push({ id: "battery", label: "Battery and charging healthy", state: battWeak ? "warn" : "pass",
    detail: battWeak ? `${r.voltage} V. Low voltage can set false codes and erase monitors.` : `${r.voltage} V` });
  if ((r.misfire || []).length) checks.push({ id: "misfire", label: "No misfires counted", state: misfires.length ? "warn" : "pass",
    detail: misfires.length ? misfires.map((c) => `cylinder ${c.cyl}: ${c.current}`).join(", ") : "" });
  if (tests.length) checks.push({ id: "selftests", label: "Emissions self-tests passing", state: failingTests.length ? "fail" : closeTests.length ? "warn" : "pass",
    detail: failingTests.length ? "Failing: " + failingTests.map((t) => MID_NAMES[t.mid] || t.mid).join(", ")
      : closeTests.length ? "Close to the limit: " + closeTests.map((t) => MID_NAMES[t.mid] || t.mid).join(", ") : "" });
  checks.push(
    { id: "cap", label: "Gas cap seals and clicks", state: "manual", detail: "The station pressure-tests the cap. A cracked seal fails it." },
    { id: "mods", label: "No unapproved emissions parts", state: "manual", detail: "Aftermarket intake, exhaust or converter parts need a CARB approval (EO) label." },
    { id: "smoke", label: "No visible smoke or exhaust leaks", state: "manual", detail: "Blue or black smoke, or a ticking exhaust leak, is a visual fail." },
  );
  const ready = checks.every((c) => c.state === "pass" || c.state === "manual") && !status.mil;

  // ---------- Repair plan ----------
  const steps = [];
  const add = (phase, s) => steps.push({ phase, ...s });

  if (battWeak) add("Before you start", {
    id: "battery", title: running ? "Fix the charging system" : "Charge or replace the weak battery", difficulty: "easy",
    why: `Battery reads ${r.voltage} V. Low voltage causes false trouble codes, and a battery that dies or gets disconnected erases every readiness monitor. Fix this before anything else.`,
    how: ["Get a free battery and alternator test at an auto parts store.", "Clean and tighten both battery terminals.",
      "If you replace the battery, do it before clearing codes, since swapping it resets the monitors anyway."],
    links: [yt("battery replacement"), web("battery replacement")],
  });

  // Codes → steps, merging pairs that share a cause
  const all = [...codes.stored.map((c) => ({ code: c, kind: "stored" })),
    ...codes.pending.filter((c) => !codes.stored.includes(c)).map((c) => ({ code: c, kind: "pending" }))];
  const used = new Set();
  const codeSteps = [];
  for (const [a, b, title, note] of PAIRS) {
    const A = all.find((x) => x.code === a), B = all.find((x) => x.code === b);
    if (A && B) { used.add(a); used.add(b); codeSteps.push({ codes: [A, B], title: `Fix ${a} and ${b}: ${title}`, pairNote: note }); }
  }
  for (const x of all) if (!used.has(x.code)) codeSteps.push({ codes: [x], title: `Fix ${x.code}: ${lookupCode(x.code).t}` });
  codeSteps.sort((p, q) => codePriority(p.codes[0].code) - codePriority(q.codes[0].code) || (p.codes[0].kind === "stored" ? -1 : 1));

  // Misfire counters with no misfire code yet: catch it before it becomes one
  const hasMisfireCode = all.some((x) => /^P030/.test(x.code));
  if (misfires.length && !hasMisfireCode) {
    const worst = misfires.reduce((a, c) => (c.current > a.current ? c : a), misfires[0]);
    codeSteps.unshift({ advisory: true, id: "misfire-counts", title: `Stop the cylinder ${worst.cyl} misfires before they set a code`,
      difficulty: "easy",
      why: `The engine computer counted ${misfires.map((c) => `${c.current} on cylinder ${c.cyl}`).join(", ")} this drive. There's no code yet, but misfires overheat the converters and can turn on the light right before your test.`,
      how: [`Pull the ignition coil on cylinder ${worst.cyl} and swap it with a neighboring cylinder. Note which coil went where.`,
        "Clear the misfire counters by driving one more trip, then re-scan. If the misfires moved with the coil, replace that coil.",
        "If they stayed on the same cylinder, replace the spark plugs (check when they were last done; due every 120,000 miles).",
        "Still misfiring with new plugs and coils? Have a shop check for intake valve carbon buildup, which is common on this engine."],
      note: "Cylinders 1, 3, 5 are on the passenger side, 2, 4, 6 on the driver side.",
      links: [yt("ignition coil replacement"), yt("spark plug replacement"), web("misfire carbon buildup intake valve cleaning")] });
  }

  for (const cs of codeSteps) {
    if (cs.advisory) { add("Fix the problems", cs); continue; }
    const first = cs.codes[0].code, d = lookupCode(first);
    const how = [...(d.f || []), ...(d.c || []).map((c) => `If that doesn't fix it, check: ${c}`)];
    const isCat = cs.codes.some((x) => /^P04(20|30)/.test(x.code));
    const closeCat = closeTests.concat(failingTests).filter((t) => /^2[12]$/.test(t.mid));
    const pendingOnly = cs.codes.every((x) => x.kind === "pending");
    const links = [yt(cs.codes.map((x) => x.code).join(" ") + " fix"), web(cs.codes.map((x) => x.code).join(" ") + " fix")];
    if (isCat) links.push(LINKS.carbCats);
    add("Fix the problems", {
      id: "code-" + cs.codes.map((x) => x.code).join("-"),
      title: cs.title,
      codes: cs.codes,
      difficulty: d.d || null,
      why: [cs.pairNote || d.m,
        pendingOnly ? "This code is pending: the car saw the problem once. Fixing it now keeps the light from coming on before your test." : "",
        isCat && closeCat.length ? `Self-test results agree: ${closeCat.map((t) => MID_NAMES[t.mid]).join(" and ")} ${closeCat.length > 1 ? "are" : "is"} at or near the failure limit.` : ""].filter(Boolean).join(" "),
      how,
      note: d.n || "",
      links,
    });
  }

  // Converter close to failing but no converter code yet
  if (!all.some((x) => /^P04(20|30)/.test(x.code))) {
    const cats = closeTests.concat(failingTests).filter((t) => /^2[12]$/.test(t.mid));
    if (cats.length) add("Fix the problems", {
      id: "cat-margin", advisory: true, title: `Watch ${cats.map((t) => MID_NAMES[t.mid].toLowerCase()).join(" and ")}: close to its limit`, difficulty: "moderate",
      why: "No converter code yet, but the self-test result is close to the failure limit. A misfire or rich fuel trim can push it over and set P0420/P0430.",
      how: ["Fix any misfires and fuel trim problems first; they damage converters.", "Check for exhaust leaks near the oxygen sensors, which skew this test.",
        "Re-scan after a week of driving. If the margin keeps shrinking, plan for a CARB-approved replacement converter."],
      links: [LINKS.carbCats, yt("catalytic converter replacement")],
    });
  }

  if (anyCodes) add("Clear and reset", {
    id: "clear", title: "Clear the codes with this app (only after the repairs are done)", difficulty: null, time: "2 minutes",
    why: "Clearing turns off the check engine light and resets every readiness monitor to Not ready. That's expected: the next steps set them again and prove the repair worked. If you clear before the repair is done, the code comes back.",
    how: ["Engine off, key ON.", "Codes tab, then Clear codes, then confirm.", "Re-scan. The light should be off, codes gone, and monitors Not ready."],
    links: [],
  });
  if (codes.permanent.length) add("Clear and reset", {
    time: "Several drives",
    id: "permanent", title: `Let the permanent code${codes.permanent.length > 1 ? "s" : ""} clear on ${codes.permanent.length > 1 ? "their" : "its"} own`, difficulty: "easy",
    why: `${codes.permanent.join(", ")} can't be erased with a scan tool. The car removes it after the repair is confirmed by the related self-test passing over several drives.`,
    how: ["Complete the drive steps below.", "Re-scan every few days. It disappears from the list once the car is satisfied."],
    links: [LINKS.barObd],
  });

  // Monitors to set: all of them after a clear, otherwise just the ones not ready
  const toSet = anyCodes ? mons.filter((m) => !m.continuous) : notReady.filter((m) => !m.continuous);
  const contNotReady = anyCodes ? [] : notReady.filter((m) => m.continuous);
  const order = ["Oxygen sensor heaters", "Oxygen sensors", "EGR / VVT", "Catalytic converter", "Fuel vapor (EVAP)"];
  toSet.sort((a, b) => (order.indexOf(a.name) + 99) % 99 - (order.indexOf(b.name) + 99) % 99);
  if (toSet.length || contNotReady.length) add("Set the readiness monitors", {
    id: "drive-rules", title: "Driving rules until every monitor is ready", difficulty: null, time: "Until all monitors are ready",
    why: "The monitors only finish under the right conditions. These habits keep you from undoing progress.",
    how: ["Don't clear codes or disconnect the battery again; either one resets everything.",
      "Avoid lots of short trips under 2 miles. The engine needs to fully warm up.",
      "Keep fuel between 1/4 and 3/4 tank so the EVAP test can run.",
      "Scan with this app every day or two. Check marks below turn green as monitors complete."],
    links: [LINKS.barReadiness],
  });
  for (const m of toSet) {
    const h = MONITOR_HOWTO[m.name] || GENERIC_MONITOR;
    add("Set the readiness monitors", {
      id: "mon-" + m.name, monitor: m.name, title: `Complete the ${m.name} monitor`, difficulty: null, time: h.time || "A few days of driving",
      why: h.why, how: h.how, links: [yt(m.name.replace(/\(.*\)/, "") + " readiness monitor drive cycle")],
      done: !anyCodes && m.ready,
    });
  }
  for (const m of contNotReady) add("Set the readiness monitors", {
    id: "mon-" + m.name, monitor: m.name, title: `Complete the ${m.name} monitor`, difficulty: null, time: "One drive",
    why: "This one runs continuously and normally completes within one drive.", how: ["Drive normally for 15 minutes or more, then re-scan."], links: [],
  });
  if (toSet.length) add("Set the readiness monitors", {
    id: "stuck", title: "If a monitor still won't complete after 2 weeks", difficulty: null, time: "Only if needed",
    why: "A monitor that never sets usually means a hidden fault that blocks it (often EVAP or a thermostat that keeps the engine cool).",
    how: ["Check the Self-test results and Live data for clues (coolant should reach about 190 to 205°F).",
      "A Lexus dealer or smog repair shop can run the monitor on demand with factory tools.",
      "California's Smog Check Referee can help with cars that can't set a monitor despite being repaired."],
    links: [LINKS.referee, web("readiness monitor won't set")],
  });

  if (steps.length) add("Verify and test", {
    id: "rescan", title: "Re-scan and confirm the dial reads Ready", difficulty: null, time: "5 minutes",
    why: "This is the same check the smog station runs: light off, no codes, every monitor ready.",
    how: ["Connect and scan.", "Overview dial points to Ready and this checklist is all green.", "If anything's still red, the plan updates with what's left."],
    links: [],
  });
  add("Verify and test", {
    id: "prep", title: "Prep for the test", difficulty: null, time: "20 minutes before the test",
    why: "Small things that make a passing car pass on the first try.",
    how: ["Drive 15 to 20 minutes right before the test so the engine and converters are hot.",
      "Tighten the gas cap until it clicks (replace it if the seal is cracked).",
      "Check your DMV renewal notice: if it says a STAR station is required, go to one.",
      "Scan once more in the parking lot. Ready means go."],
    links: [LINKS.barObd],
  });
  if (anyCodes || notReady.length) add("Verify and test", {
    id: "assist", title: "If repairs cost more than you can cover", difficulty: null,
    why: "California's Consumer Assistance Program helps income-eligible owners pay for emissions repairs after a failed smog check. Repairs must be approved first and done at a participating station.",
    how: ["Get the official smog test (and failure) first.", "Apply before starting the repair, since work done earlier isn't covered."],
    links: [LINKS.cap],
  });

  steps.forEach((s, i) => { s.n = i + 1; s.time = s.time || (s.difficulty ? TIME[s.difficulty] : null); });
  return { ready, checks, steps };
}

if (typeof module !== "undefined") module.exports = { buildSmogPlan, codePriority };
