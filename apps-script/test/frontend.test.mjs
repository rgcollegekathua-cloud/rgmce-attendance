import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, "..", "..", "docs", "app.js"), "utf8");

function makeElement(id) {
  return {
    id,
    className: "",
    textContent: "",
    disabled: false,
    classList: {
      added: [],
      add(name) { this.added.push(name); },
      remove() {},
      toggle(name, force) {
        if (force) this.added.push(name);
        return !!force;
      }
    }
  };
}

function makeButtons() {
  return {
    "btn-arrival": { disabled: false, textContent: "" },
    "btn-departure": { disabled: false, textContent: "" },
    "btn-leave": { disabled: false, textContent: "" },
    "status-value": makeElement("status-value"),
    "arrival-time": makeElement("arrival-time"),
    "departure-time": makeElement("departure-time"),
    "action-note": makeElement("action-note"),
    "window-status": makeElement("window-status")
  };
}

function loadApp(buttons, win) {
  const ctx = {
    console: { log() { }, warn() { }, error() { } },
    window: win,
    URLSearchParams,
    document: {
      getElementById(id) {
        return buttons[id] || null;
      },
      addEventListener() {}
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: () => Promise.reject(new Error("no network in tests")),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    confirm: () => true,
    navigator: {},
    Promise,
    Date,
    JSON,
    Number,
    String,
    Math,
    Object,
    Array,
    Error
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}

function state(buttons, data, configError) {
  const ctx = loadApp(buttons);
  if (configError) ctx.state.configError = configError;
  ctx.updateActionButtons(data);
  return {
    arrival: buttons["btn-arrival"].disabled,
    departure: buttons["btn-departure"].disabled,
    leave: buttons["btn-leave"].disabled
  };
}

test("departure is enabled after arrival is marked", () => {
  const s = state(makeButtons(), {
    marked: true,
    arrivalTime: "09:10:00",
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.equal(s.arrival, true, "arrival must be disabled");
  assert.equal(s.departure, false, "departure must be enabled");
  assert.equal(s.leave, true, "leave must be disabled once attendance exists");
});

test("departure stays disabled after 3 PM even when arrival is marked", () => {
  const s = state(makeButtons(), {
    marked: true,
    arrivalTime: "09:10:00",
    departureTime: null,
    leave: false,
    attendanceOpen: false
  });
  assert.equal(s.arrival, true);
  assert.equal(s.departure, true);
  assert.equal(s.leave, true);
});

test("all actions are disabled once departure is marked", () => {
  const s = state(makeButtons(), {
    marked: true,
    arrivalTime: "09:10:00",
    departureTime: "14:00:00",
    leave: false,
    attendanceOpen: true
  });
  assert.deepEqual(s, { arrival: true, departure: true, leave: true });
});

test("all actions are disabled when leave is recorded", () => {
  const s = state(makeButtons(), {
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: true,
    attendanceOpen: true
  });
  assert.deepEqual(s, { arrival: true, departure: true, leave: true });
});

test("before arrival only the arrival button is enabled inside working hours", () => {
  const s = state(makeButtons(), {
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.deepEqual(s, { arrival: false, departure: true, leave: false });
});

test("all three actions are disabled outside working hours", () => {
  const s = state(makeButtons(), {
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: false
  });
  assert.deepEqual(s, { arrival: true, departure: true, leave: true });
});

test("leave is available before arrival inside working hours", () => {
  const s = state(makeButtons(), {
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.deepEqual(s, { arrival: false, departure: true, leave: false });
});

test("leave is disabled after 3 PM even when nothing is marked yet", () => {
  const s = state(makeButtons(), {
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: false
  });
  assert.equal(s.leave, true);
});

test("arrival and departure stay disabled when the college location is unknown", () => {
  const s = state(
    makeButtons(),
    {
      marked: true,
      arrivalTime: "09:10:00",
      departureTime: null,
      leave: false,
      attendanceOpen: true
    },
    "Could not load the college location from the server."
  );
  assert.equal(s.arrival, true, "arrival must be disabled without a known location");
  assert.equal(s.departure, true, "departure must be disabled without a known location");
  assert.equal(s.leave, true, "leave must be disabled once attendance exists");
});

test("leave still works when the college location is unknown", () => {
  const s = state(
    makeButtons(),
    {
      marked: false,
      arrivalTime: null,
      departureTime: null,
      leave: false,
      attendanceOpen: true
    },
    "Could not load the college location from the server."
  );
  assert.equal(s.arrival, true, "arrival must be disabled without a known location");
  assert.equal(s.departure, true, "departure must be disabled without a known location");
  assert.equal(s.leave, false, "leave does not need a location and stays available");
});

test("the college location is never guessed from hard coded coordinates", () => {
  const source = fs.readFileSync(path.join(here, "..", "..", "docs", "app.js"), "utf8");
  assert.ok(!/FALLBACK_COLLEGE/.test(source), "no fallback college coordinates are allowed");
  assert.ok(
    !/collegeLat[\s\S]{0,200}FALLBACK/i.test(source),
    "the config response must not be mixed with fallback coordinates"
  );
});

test("a failed config load explains the problem instead of showing a raw network error", async () => {
  const ctx = loadApp(makeButtons());
  await assert.rejects(() => ctx.loadServerConfig(), /college location/i);
  assert.ok(ctx.state.configError, "the original reason must be kept for the admin");
});

test("server attendanceOpen is used instead of the device clock", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.updateActionButtons({
    marked: true,
    arrivalTime: "09:10:00",
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.equal(buttons["btn-departure"].disabled, false);
});

test("a late arrival is displayed with the backend status", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: "10:30:00",
    departureTime: null,
    status: "Late",
    leave: false
  });
  assert.equal(buttons["status-value"].textContent, "Late");
  assert.ok(buttons["status-value"].classList.added.includes("late"));
});

test("an on-time arrival is displayed as On time", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: "09:30:00",
    departureTime: null,
    status: "On time",
    leave: false
  });
  assert.equal(buttons["status-value"].textContent, "On time");
  assert.ok(buttons["status-value"].classList.added.includes("on-time"));
});

test("a finished day keeps the backend status", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: "10:30:00",
    departureTime: "14:00:00",
    status: "Late",
    leave: false
  });
  assert.equal(buttons["status-value"].textContent, "Late");
  assert.ok(buttons["status-value"].classList.added.includes("done"));
});

test("arrival and departure times are shown as HH:MM AM/PM", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: "09:10:00",
    departureTime: "1899-12-30T08:30:00.000Z",
    leave: false
  });
  assert.equal(buttons["arrival-time"].textContent, "09:10 AM");
  assert.match(buttons["departure-time"].textContent, /^\d{2}:\d{2} (AM|PM)$/);
  assert.ok(!buttons["departure-time"].textContent.includes("1899"));
});

test("afternoon times are shown as PM", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: "14:05:00",
    departureTime: null,
    leave: false
  });
  assert.equal(buttons["arrival-time"].textContent, "02:05 PM");
});

test("a day with nothing marked is displayed as Not marked", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: null,
    departureTime: null,
    status: null,
    hoursWorked: null,
    leave: false
  });
  assert.equal(buttons["status-value"].textContent, "Not marked");
});

test("a recorded leave is displayed as Leave", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.renderToday({
    arrivalTime: null,
    departureTime: null,
    status: null,
    leave: true
  });
  assert.equal(buttons["status-value"].textContent, "Leave");
});

test("the next permitted action is explained before arrival", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.updateActionButtons({
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.match(buttons["action-note"].textContent, /Mark Arrival to begin/i);
});

test("the next permitted action is explained after arrival", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.updateActionButtons({
    marked: true,
    arrivalTime: "09:10:00",
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.match(buttons["action-note"].textContent, /Mark Departure/i);
});

test("the attendance window is explained when actions are closed", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.updateActionButtons({
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: false
  });
  assert.match(buttons["action-note"].textContent, /8:00 AM and 3:00 PM/);
});

test("a missing campus location explains how to retry", () => {
  const buttons = makeButtons();
  const ctx = loadApp(buttons);
  ctx.state.configError = "Could not load the college location from the server.";
  ctx.updateActionButtons({
    marked: false,
    arrivalTime: null,
    departureTime: null,
    leave: false,
    attendanceOpen: true
  });
  assert.match(buttons["action-note"].textContent, /Campus location is unavailable/i);
  assert.equal(buttons["btn-arrival"].disabled, true);
  assert.equal(buttons["btn-leave"].disabled, false);
});

test("frontend never renders the teacher id after it is entered", () => {
  const html = fs.readFileSync(path.join(here, "..", "..", "docs", "index.html"), "utf8");
  assert.ok(!/id="confirm-id"/.test(html), "confirmation view must not show a teacher id element");
  assert.ok(!/id="home-id"/.test(html), "home view must not show a teacher id element");
  assert.ok(!/placeholder=/.test(html), "no placeholder teacher id hints");
  assert.ok(!/e\.g\.|example\s*id|T\d{3}/i.test(html), "no example teacher ids in the markup");
});

test("marking refreshes the cached server face configuration", async () => {
  const ctx = loadApp(makeButtons());
  ctx.state.serverConfig = { requireFace: true, lat: 32.7, lng: 75.3 };
  let calls = 0;
  ctx.fetch = () => {
    calls++;
    return Promise.resolve({
      ok: true,
      json: () => Promise.resolve({
        ok: true, collegeLat: 32.7, collegeLng: 75.3, radiusM: 100, maxAccuracyM: 150,
        requireFace: false, requireWifi: false, faceMatchThreshold: 0.6, faceConfigValid: true
      })
    });
  };
  await ctx.loadServerConfig(true);
  assert.equal(calls, 1, "a forced refresh must hit the server");
  assert.equal(ctx.state.serverConfig.requireFace, false);
  assert.match(code, /loadServerConfig\(true\)/, "markAttendance must force a refresh");
});

test("attendance capture clicks a still frame and rechecks exactly one face", () => {
  assert.ok(!/detectSingleFace\(video/.test(code), "the final capture must not use detectSingleFace");
  assert.match(code, /function snapshot\(\)/);
  assert.match(code, /var frame = snapshot\(\)/);
  assert.match(code, /detectAllFaces\(frame, options\)\s*\.withFaceLandmarks\(\)\s*\.withFaceDescriptors\(\)/);
  assert.match(code, /singles\.length\s*>\s*1/);
});

test("enrollment and attendance stable face capture implementation is identical", () => {
  const html = fs.readFileSync(path.join(here, "..", "..", "docs", "enroll.html"), "utf8");
  const extract = (src, startMarker, endMarker) => {
    const start = src.indexOf(startMarker);
    const end = src.indexOf(endMarker, start);
    assert.ok(start > -1 && end > start, `markers must exist: ${startMarker}`);
    return src.slice(start, end).replace(/\s+/g, " ").trim();
  };
  const appCap = extract(code, "function createStableFaceCapture()", "function captureFaceDescriptor(video, session)");
  const htmlCap = extract(html, "function createStableFaceCapture()", "function stopCamera()");
  assert.equal(appCap, htmlCap, "stable capture must be identical in app.js and enroll.html");
  assert.match(appCap, /STABLE_FRAMES_REQUIRED/);
  assert.ok(!/closedFrames/.test(appCap), "frame counters for blink must not be used");
  assert.ok(!/createBlinkDetector/.test(code), "blink detector must be removed from app.js");
  assert.ok(!/createBlinkDetector/.test(html), "blink detector must be removed from enroll.html");
  assert.ok(!/eyeAspectRatio/.test(code), "EAR must be removed from app.js");
  assert.ok(!/eyeAspectRatio/.test(html), "EAR must be removed from enroll.html");
  assert.ok(!/setTimeout\(tick, 350\)/.test(code), "attendance must not use 350ms blink polling");
  assert.ok(!/setTimeout\(tick, 350\)/.test(html), "enrollment must not use 350ms blink polling");
});

function loadStableCapture() {
  const html = fs.readFileSync(path.join(here, "..", "..", "docs", "enroll.html"), "utf8");
  const start = html.indexOf("function createStableFaceCapture()");
  const end = html.indexOf("function stopCamera()", start);
  const src = html.slice(start, end);
  const ctx = { Math, Number, console };
  vm.createContext(ctx);
  vm.runInContext(src + "\nthis.createStableFaceCapture = createStableFaceCapture;", ctx);
  return ctx.createStableFaceCapture;
}

test("stable capture requires consecutive single-face frames before ready", () => {
  const createStableFaceCapture = loadStableCapture();
  const s = createStableFaceCapture();
  assert.deepStrictEqual({ ...s.observe(1) }, { stableCount: 1, ready: false, required: 3 });
  assert.deepStrictEqual({ ...s.observe(1) }, { stableCount: 2, ready: false, required: 3 });
  assert.deepStrictEqual({ ...s.observe(1) }, { stableCount: 3, ready: true, required: 3 });
});

test("stable capture resets on no-face or multiple-face frames", () => {
  const createStableFaceCapture = loadStableCapture();
  const s = createStableFaceCapture();
  s.observe(1); s.observe(1);
  assert.equal(s.observe(0).ready, false);
  assert.equal(s.observe(1).stableCount, 1);
  s.observe(1);
  assert.equal(s.observe(2).ready, false);
  assert.equal(s.observe(1).stableCount, 1);
});

test("stable capture reset clears progress", () => {
  const createStableFaceCapture = loadStableCapture();
  const s = createStableFaceCapture();
  s.observe(1); s.observe(1);
  s.reset();
  assert.equal(s.observe(1).stableCount, 1);
});

function loadFaceBoxStable() {
  const start = code.indexOf("function isFaceBoxStable_");
  const end = code.indexOf("function captureFaceDescriptor", start);
  assert.ok(start > -1 && end > start, "isFaceBoxStable_ must exist in app.js");
  const src = code.slice(start, end);
  const ctx = { Math };
  vm.createContext(ctx);
  vm.runInContext(src + "\nthis.isFaceBoxStable_ = isFaceBoxStable_;", ctx);
  return ctx.isFaceBoxStable_;
}

test("face hold rejects movement and size changes", () => {
  const isFaceBoxStable_ = loadFaceBoxStable();
  const box = { x: 100, y: 100, width: 200, height: 200 };
  assert.equal(isFaceBoxStable_(box, { ...box }), true);
  assert.equal(isFaceBoxStable_(box, { x: 115, y: 100, width: 200, height: 200 }), true);
  assert.equal(isFaceBoxStable_(box, { x: 130, y: 100, width: 200, height: 200 }), false);
  assert.equal(isFaceBoxStable_(box, { x: 100, y: 100, width: 260, height: 200 }), false);
  assert.equal(isFaceBoxStable_(box, { x: 100, y: 100, width: 200, height: 260 }), false);
});

test("face capture waits for a steady hold before clicking the still", () => {
  assert.match(code, /HOLD_STILL_MS\s*=\s*1500/);
  assert.match(code, /isFaceBoxStable_\(lastBox, box\)/);
  assert.match(code, /Face moved\. Hold still and look at the camera\./);
  assert.match(code, /Hold still\.\.\. /);
});

test("enrollment uses stable single-face capture with clear status messages", () => {
  const html = fs.readFileSync(path.join(here, "..", "..", "docs", "enroll.html"), "utf8");
  assert.ok(!/detectSingleFace\(/.test(html), "enrollment must not use detectSingleFace");
  assert.match(html, /function snapshot\(\)/);
  assert.match(html, /var frame = snapshot\(\)/);
  assert.match(html, /detectAllFaces\(frame, options\)\s*\.withFaceLandmarks\(\)\s*\.withFaceDescriptors\(\)/);
  assert.match(html, /singles\.length\s*>\s*1/);
  assert.match(html, /createStableFaceCapture\(\)/);
  assert.match(html, /HOLD_STILL_MS\s*=\s*1500/);
  assert.match(html, /isFaceBoxStable_\(lastBox, box\)/);
  assert.match(html, /Face moved\. Hold still and look at the camera\./);
  assert.match(html, /Hold still\.\.\. /);
  assert.match(html, /Detecting face\.\.\. hold still/);
  assert.match(html, /Capturing face\.\.\./);
  assert.match(html, /No face detected\. Move closer\./);
  assert.match(html, /Multiple faces detected\. Only the teacher should be visible\./);
  assert.match(html, /stability\.reset\(\)/);
  assert.match(html, /Opening camera\.\.\./);
  assert.match(html, /Saving face template\.\.\./);
  assert.ok(!/blink/i.test(html), "no blink wording in enrollment");
  assert.ok(!/EAR/.test(html), "no EAR diagnostics in enrollment");
  assert.match(html, /tokenRetired\s*===\s*false/);
  assert.match(html, /could not be retired/i);
});

test("attendance verification uses stable single-face capture and keeps face match flow", () => {
  assert.match(code, /createStableFaceCapture\(\)/);
  assert.match(code, /HOLD_STILL_MS\s*=\s*1500/);
  assert.match(code, /isFaceBoxStable_\(lastBox, box\)/);
  assert.match(code, /Face moved\. Hold still and look at the camera\./);
  assert.match(code, /Hold still\.\.\. /);
  assert.match(code, /Detecting face\.\.\. hold still/);
  assert.match(code, /Capturing face\.\.\./);
  assert.match(code, /No face detected\. Move closer and face the camera\./);
  assert.match(code, /Multiple faces detected\. Only you should be visible\./);
  assert.match(code, /verifyFace\(\)/);
  assert.match(code, /loadFaceApi\(\)/);
  assert.match(code, /withFaceLandmarks\(\)\.withFaceDescriptors\(\)/);
  assert.ok(!/blink/i.test(code), "no blink wording in app.js");
  assert.ok(!/EAR/.test(code), "no EAR in app.js");
});

test("admin enrollment page creates a face-checked, teacher-bound token link", () => {
  const html = fs.readFileSync(path.join(here, "..", "..", "docs", "admin-enroll.html"), "utf8");
  assert.match(html, /action:\s*"createEnrollToken"/);
  assert.match(html, /adminTeacherId:\s*adminId/);
  assert.match(html, /targetTeacherId:\s*targetId/);
  assert.match(html, /descriptor:\s*descriptor/);
  assert.match(html, /ADMIN_TEACHER_IDS/);
  assert.match(html, /HOLD_STILL_MS\s*=\s*1500/);
  assert.match(html, /isFaceBoxStable_\(lastBox, box\)/);
  assert.match(html, /Face moved\. Hold still and look at the camera\./);
  assert.match(html, /Hold still\.\.\. /);
  assert.match(html, /link\.hash\s*=/);
  assert.ok(!/token\s*=\s*prompt\(/i.test(html), "the token must be generated server-side");
});

test("enrollment page prefills a token link from the URL fragment", () => {
  const html = fs.readFileSync(path.join(here, "..", "..", "docs", "enroll.html"), "utf8");
  assert.match(html, /window\.location\.hash/);
  assert.match(html, /params\.get\("teacher"\)/);
  assert.match(html, /params\.get\("token"\)/);
});

test("browser liveness is documented as not spoof-proof", () => {
  const index = fs.readFileSync(path.join(here, "..", "..", "docs", "index.html"), "utf8");
  const enroll = fs.readFileSync(path.join(here, "..", "..", "docs", "enroll.html"), "utf8");
  assert.match(index, /not spoof-proof/i);
  assert.match(enroll, /not strong biometric authentication|not spoof-proof/i);
});

test("local test mode is gated to localhost localTest=1 and uses testFaceMatch action", () => {
  const index = fs.readFileSync(path.join(here, "..", "..", "docs", "index.html"), "utf8");
  assert.match(index, /id="local-test-panel"/);
  assert.match(index, /id="btn-face-test"/);
  assert.match(code, /function isLocalTestBuild\(\)/);
  assert.match(code, /params\.get\("localTest"\) === "1"/);
  assert.match(code, /host === "localhost" \|\| host === "127\.0\.0\.1" \|\| host === "\[::1\]"/);
  assert.match(code, /action: "testFaceMatch"/);
  assert.match(code, /runFaceMatchTest\(\)/);
  assert.match(code, /action: "mark"/);
  assert.match(code, /action: "leave"/);
});

test("local test mode only turns on for local or tunnel hosts with localTest=1", () => {
  const cases = [
    ["localhost", "?localTest=1", true],
    ["127.0.0.1", "?localTest=1", true],
    ["[::1]", "?localTest=1", true],
    ["abc.loca.lt", "?localTest=1", true],
    ["abc.ngrok-free.app", "?localTest=1", true],
    ["abc.trycloudflare.com", "?localTest=1", true],
    ["localhost", "", false],
    ["localhost", "?localTest=0", false],
    ["example.github.io", "?localTest=1", false],
    ["evil-ngrok-free.app", "?localTest=1", false],
    ["notlocalhost", "?localTest=1", false]
  ];
  for (const [hostname, search, expected] of cases) {
    const ctx = loadApp(makeButtons(), { location: { hostname, search } });
    assert.equal(ctx.LOCAL_TEST_MODE, expected, hostname + search);
    assert.equal(ctx.isLocalTestBuild(), expected, hostname + search);
  }
});

test("wifi verification fetches a teacher-bound gateway token and never trusts browser network data", async () => {
  const ctx = loadApp(makeButtons());
  ctx.state.teacher = { teacherId: "T001", name: "Dr Asha Sharma" };
  ctx.CONFIG.WIFI_VERIFIER_URL = "https://wifi.example/verify";
  let seenUrl = null;
  ctx.fetch = (url) => {
    seenUrl = url;
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true, token: "signed.token" }) });
  };
  const token = await ctx.verifyCollegeWifi({ requireWifi: true }, "T001");
  assert.equal(token, "signed.token");
  assert.match(seenUrl, /teacherId=T001/);
  assert.ok(!/data\.network/.test(code), "must not trust a browser-reported network name");
  assert.ok(!/network\s*===\s*["']rgmce["']/.test(code), "must not accept a browser network claim");
});

test("wifi verification rejects a response without a signed token", async () => {
  const ctx = loadApp(makeButtons());
  ctx.CONFIG.WIFI_VERIFIER_URL = "https://wifi.example/verify";
  ctx.fetch = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ network: "rgmce" }) });
  await assert.rejects(
    () => ctx.verifyCollegeWifi({ requireWifi: true }, "T001"),
    /college wi-fi/i
  );
});

test("mark payload carries the gateway token and no browser network claims", () => {
  assert.match(code, /payload\.wifiToken\s*=\s*ctx\.wifiToken/);
  assert.match(code, /verifyCollegeWifi\(ctx\.cfg, state\.teacher\.teacherId\)/);
});
