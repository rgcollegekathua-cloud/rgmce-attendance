/**
 * RGMCE Teacher Attendance - Google Apps Script backend
 *
 * One-time setup from the Apps Script editor (script.google.com):
 *   1. Tools > Script properties > add key SPREADSHEET_ID  (or run setup(id) once)
 *   2. Run setup("YOUR_SPREADSHEET_ID") and authorise.
 *   3. Deploy > New deployment > Web app > Execute as: Me, Access: Anyone.
 *   4. Copy the Web app URL into docs/app.js (CONFIG.ENDPOINT).
 *
 * All dates and times use Asia/Kolkata.
 */

var TIMEZONE = "Asia/Kolkata";
var FMT_DATE = "yyyy-MM-dd";
var FMT_TIME = "HH:mm:ss";
var SHEET_TEACHERS = "Teachers";
var SHEET_ATTENDANCE = "Attendance";
var SHEET_CONFIG = "Config";
var SHEET_LEAVE = "Leaves";
var SHEET_FACES = "Faces";
var LOCK_WAIT_MS = 10000;
var ENROLL_TOKEN_TTL_SECONDS = 900;

// Face templates: only this version is understood. Older/newer versions must
// be re-enrolled rather than silently accepted.
var FACE_TEMPLATE_VERSION = "1";
var DESCRIPTOR_LENGTH = 128;
// face-api.js descriptors are small floats. Reject fabricated/huge values.
var DESCRIPTOR_ABS_LIMIT = 10;
// face-api.js defaults to 0.6 for the same person. Values above 0.6 are too
// permissive; values below 0.35 cause frequent false rejects. Out-of-range or
// non-numeric configuration is rejected rather than silently clamped.
var FACE_THRESHOLD_DEFAULT = 0.6;
var FACE_THRESHOLD_MIN = 0.35;
var FACE_THRESHOLD_MAX = 0.6;
var EARTH_RADIUS_M = 6371000;

var CONFIG_DEFAULTS = [
  ["COLLEGE_LAT", 32.40467558],
  ["COLLEGE_LNG", 75.50894737],
  ["RADIUS_M", 200],
  ["LATE_AFTER", "10:00"],
  ["MAX_ACCURACY_M", 250],
  // Verification flags. Both stay "no" until enrollment and testing are done.
  ["REQUIRE_FACE", "no"],
  ["REQUIRE_WIFI", "no"],
  // The no-write face test (testFaceMatch) is a matching oracle. It stays off on
  // the live endpoint and is enabled only on a separate test deployment.
  ["ENABLE_FACE_TEST", "no"],
  // Euclidean distance between two 128-D face descriptors. face-api.js treats
  // <= 0.6 as the same person; lower is stricter.
  ["FACE_MATCH_THRESHOLD", 0.6],
  // Maximum accepted lifetime of a Wi-Fi proof token minted by the gateway
  // (Cloudflare Worker). The gateway's own TTL must not exceed this value.
  ["WIFI_TOKEN_TTL_S", 120],
  // Comma-separated Teacher IDs allowed to create enrollment tokens from the
  // frontend admin page. Empty disables the frontend admin action; the Apps
  // Script helper createEnrollmentToken() still works as a fallback.
  ["ADMIN_TEACHER_IDS", ""]
];

var HEADERS_TEACHERS = ["Teacher ID", "Teacher Name", "Active"];
var HEADERS_FACES = [
  "Teacher ID", "Face Template", "Face Registered At", "Template Version", "Consent At"
];
var HEADERS_ATTENDANCE = [
  "Teacher ID", "Teacher Name", "Date", "Arrival Time", "Departure Time",
  "Arrival Latitude", "Arrival Longitude", "Departure Latitude", "Departure Longitude",
  "Status", "Hours Worked"
];
var HEADERS_LEAVE = ["Teacher ID", "Teacher Name", "Date", "Leave Time", "Marked At"];

function doGet(e) {
  return jsonOut_({ ok: true, service: "rgmce-attendance" });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_WAIT_MS);
  } catch (err) {
    return jsonOut_({ ok: false, error: "The server is busy. Please try again in a moment." });
  }
  try {
    var payload = parsePayload_(e);
    if (!payload.action) return jsonOut_({ ok: false, error: "Missing action." });

    if (payload.action === "config") return jsonOut_(handleConfig_());
    if (payload.action === "identify") return jsonOut_(handleIdentify_(payload));
    if (payload.action === "today") return jsonOut_(handleToday_(payload));
    if (payload.action === "mark") return jsonOut_(handleMark_(payload));
    if (payload.action === "leave") return jsonOut_(handleLeave_(payload));
    if (payload.action === "enrollFace") return jsonOut_(handleEnrollFace_(payload));
    if (payload.action === "createEnrollToken") return jsonOut_(handleCreateEnrollToken_(payload));
    if (payload.action === "testFaceMatch") return jsonOut_(handleTestFaceMatch_(payload));
    return jsonOut_({ ok: false, error: "Unknown action." });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function setup(spreadsheetId) {
  if (!spreadsheetId) throw new Error("Pass the spreadsheet ID, e.g. setup('1AbC...').");
  PropertiesService.getScriptProperties().setProperty("SPREADSHEET_ID", String(spreadsheetId).trim());
  var ss = SpreadsheetApp.openById(String(spreadsheetId).trim());

  var teachers = ensureSheet_(ss, SHEET_TEACHERS, HEADERS_TEACHERS);
  ensureSheet_(ss, SHEET_ATTENDANCE, HEADERS_ATTENDANCE);
  ensureSheet_(ss, SHEET_LEAVE, HEADERS_LEAVE);
  ensureSheet_(ss, SHEET_FACES, HEADERS_FACES);
  var config = ensureSheet_(ss, SHEET_CONFIG, ["Key", "Value"]);

  if (teachers.getLastRow() < 2) {
    teachers.appendRow(["T001", "Sample Teacher (replace me)", "yes"]);
  }
  seedConfig_(config);
  return "Spreadsheet connected. Teachers: " + ss.getUrl();
}

function handleConfig_() {
  var cfg = readConfig_();
  var faceThreshold = faceMatchThreshold_(cfg);
  return {
    ok: true,
    collegeLat: cfg.COLLEGE_LAT,
    collegeLng: cfg.COLLEGE_LNG,
    radiusM: cfg.RADIUS_M,
    lateAfter: minutesToTime_(minutesOfDay_(cfg.LATE_AFTER)),
    maxAccuracyM: cfg.MAX_ACCURACY_M,
    requireFace: isYes_(cfg.REQUIRE_FACE),
    requireWifi: isYes_(cfg.REQUIRE_WIFI),
    faceMatchThreshold: faceThreshold,
    faceConfigValid: faceThreshold != null
  };
}

function handleIdentify_(payload) {
  var teacherId = normalizeId_(payload.teacherId);
  if (!teacherId) return { ok: false, error: "Please enter your Teacher ID." };

  var teacher = findTeacher_(teacherId);
  if (!teacher) return { ok: false, code: "TEACHER_NOT_FOUND", error: "Teacher ID not found. Please check the ID and try again." };
  if (!teacher.active) return { ok: false, code: "TEACHER_INACTIVE", error: "This Teacher ID is inactive. Please contact the college administrator." };

  return { ok: true, teacherId: teacher.teacherId, name: teacher.name };
}

function formatTimeForResponse_(val) {
  if (val === "" || val == null) return null;
  if (Object.prototype.toString.call(val) === "[object Date]" && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, TIMEZONE, "HH:mm:ss");
  }
  return String(val).trim();
}

function handleToday_(payload) {
  var teacherId = normalizeId_(payload.teacherId);
  if (!teacherId) return { ok: false, error: "Please enter your Teacher ID." };

  var teacher = findTeacher_(teacherId);
  if (!teacher || !teacher.active) return { ok: false, error: "This Teacher ID is inactive. Please contact the college administrator." };

  var sheet = attendanceSheet_();
  var today = todayStr_();
  var now = new Date();
  var row = findAttendanceRow_(sheet, teacherId, today);
  var leaveSheet = leaveSheet_();
  var leaveRow = findLeaveRow_(leaveSheet, teacherId, today);
  var serverState = {
    date: today,
    serverTime: Utilities.formatDate(now, TIMEZONE, FMT_TIME),
    attendanceOpen: isWithinAllowedHours_(now)
  };

  if (row < 0 && leaveRow < 0) {
    return {
      ok: true,
      marked: false,
      leave: false,
      date: serverState.date,
      serverTime: serverState.serverTime,
      attendanceOpen: serverState.attendanceOpen,
      arrivalTime: null,
      departureTime: null,
      status: null,
      hoursWorked: null
    };
  }
  var values = row >= 0 ? sheet.getRange(row, 1, 1, HEADERS_ATTENDANCE.length).getValues()[0] : null;
  var arrT = values ? emptyToNull_(values[3]) : null;
  var depT = values ? emptyToNull_(values[4]) : null;
  return {
    ok: true,
    marked: arrT ? true : false,
    leave: leaveRow >= 0,
    date: serverState.date,
    serverTime: serverState.serverTime,
    attendanceOpen: serverState.attendanceOpen,
    arrivalTime: arrT ? formatTimeForResponse_(arrT) : null,
    departureTime: depT ? formatTimeForResponse_(depT) : null,
    status: values ? emptyToNull_(values[9]) : null,
    hoursWorked: values ? emptyToNull_(values[10]) : null
  };
}

function handleMark_(payload) {
  var teacherId = normalizeId_(payload.teacherId);
  var type = String(payload.type || "").toLowerCase();
  if (!teacherId) return { ok: false, error: "Please enter your Teacher ID." };
  if (type !== "arrival" && type !== "departure") return { ok: false, error: "Invalid mark type." };

  var coords = validateCoords_(payload.lat, payload.lng);
  if (!coords) return { ok: false, error: "Unable to verify your location reading. Please try again." };

  var teacher = findTeacher_(teacherId);
  if (!teacher) return { ok: false, error: "Teacher ID not found. Please check the ID and try again." };
  if (!teacher.active) return { ok: false, error: "This Teacher ID is inactive. Please contact the college administrator." };

  var cfg = readConfig_();
  var evidence = verifyMarkEvidence_(teacherId, payload, cfg);
  if (!evidence.ok) return evidence;

  var sheet = attendanceSheet_();
  var leaveSheet = leaveSheet_();
  var today = todayStr_();
  if (findLeaveRow_(leaveSheet, teacherId, today) >= 0) {
    return { ok: false, error: "Your Leave has already been recorded for today." };
  }
  var now = new Date();
  var timeStr = Utilities.formatDate(now, TIMEZONE, FMT_TIME);
  if (!isWithinAllowedHours_(now)) {
    return { ok: false, error: "Attendance can be marked between 8:00 AM and 3:00 PM IST." };
  }
  var row = findAttendanceRow_(sheet, teacherId, today);

  if (type === "arrival") {
    var arrivalStatus = statusFor_(timeStr, cfg.LATE_AFTER);
    if (row > 0) {
      var existingArr = sheet.getRange(row, 4).getValue();
      if (emptyToNull_(existingArr)) {
        return { ok: false, error: "Your Check-in has already been recorded for today at " + existingArr + "." };
      }
      sheet.getRange(row, 4).setValue(timeStr);
      sheet.getRange(row, 6).setValue(coords.lat);
      sheet.getRange(row, 7).setValue(coords.lng);
      sheet.getRange(row, 10).setValue(arrivalStatus);
      return { ok: true, type: "arrival", time: timeStr, date: today, status: arrivalStatus };
    }
    sheet.appendRow([
      teacher.teacherId, teacher.name, today, timeStr, "",
      coords.lat, coords.lng, "", "", arrivalStatus, ""
    ]);
    return { ok: true, type: "arrival", time: timeStr, date: today, status: arrivalStatus };
  }

  if (row < 0) {
    return { ok: false, error: "Your Check-in has not been recorded today. Please check in first." };
  }
  var valuesDep = sheet.getRange(row, 1, 1, HEADERS_ATTENDANCE.length).getValues()[0];
  var arrivalTimeDep = emptyToNull_(valuesDep[3]);
  if (!arrivalTimeDep) {
    row = findAttendanceRow_(sheet, teacherId, today);
    if (row >= 0) {
      valuesDep = sheet.getRange(row, 1, 1, HEADERS_ATTENDANCE.length).getValues()[0];
      arrivalTimeDep = emptyToNull_(valuesDep[3]);
    }
  }
  if (!arrivalTimeDep) {
    return { ok: false, error: "Your Check-in has not been recorded today. Please check in first." };
  }
  if (emptyToNull_(valuesDep[4])) {
    return { ok: false, error: "Your Check-out has already been recorded for today at " + valuesDep[4] + "." };
  }

  var hoursDep = hoursBetween_(arrivalTimeDep, timeStr);
  sheet.getRange(row, 5).setValue(timeStr);
  sheet.getRange(row, 8).setValue(coords.lat);
  sheet.getRange(row, 9).setValue(coords.lng);
  sheet.getRange(row, 11).setValue(hoursDep);
  return { ok: true, type: "departure", time: timeStr, date: today, hoursWorked: hoursDep };
}

function handleLeave_(payload) {
  var teacherId = normalizeId_(payload.teacherId);
  if (!teacherId) return { ok: false, error: "Please enter your Teacher ID." };

  var teacher = findTeacher_(teacherId);
  if (!teacher) return { ok: false, error: "Teacher ID not found. Please check the ID and try again." };
  if (!teacher.active) return { ok: false, error: "This Teacher ID is inactive. Please contact the college administrator." };

  var sheet = attendanceSheet_();
  var leaveSheet = leaveSheet_();
  var today = todayStr_();
  var now = new Date();
  if (findLeaveRow_(leaveSheet, teacherId, today) >= 0) {
    return { ok: false, error: "Leave has already been recorded for today." };
  }
  if (!isWithinAllowedHours_(now)) {
    return { ok: false, error: "Leave can be recorded between 8:00 AM and 3:00 PM IST." };
  }
  var attRow = findAttendanceRow_(sheet, teacherId, today);
  if (attRow >= 0) {
    var valuesL = sheet.getRange(attRow, 1, 1, HEADERS_ATTENDANCE.length).getValues()[0];
    if (emptyToNull_(valuesL[3]) || emptyToNull_(valuesL[4])) {
      return { ok: false, error: "Leave cannot be recorded after Check-in or Check-out has been marked today." };
    }
  }
  var timeStr = Utilities.formatDate(now, TIMEZONE, FMT_TIME);
  var markedAt = Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd HH:mm:ss");
  try {
    leaveSheet.appendRow([teacher.teacherId, teacher.name, today, timeStr, markedAt]);
  } catch (e) {
    var ss2 = getSheet_();
    leaveSheet = ss2.getSheetByName(SHEET_LEAVE);
    if (!leaveSheet) {
      leaveSheet = ss2.insertSheet(SHEET_LEAVE);
      if (leaveSheet.getLastRow() === 0) {
        leaveSheet.appendRow(HEADERS_LEAVE);
        leaveSheet.setFrozenRows(1);
      }
    }
    leaveSheet.appendRow([teacher.teacherId, teacher.name, today, timeStr, markedAt]);
  }
  // Set attendance status to Leave if row exists or ensure sheet shows Leave
  if (attRow >= 0) {
    sheet.getRange(attRow, 10).setValue("Leave");
  }
  return { ok: true, type: "leave", time: timeStr, date: today };
}

function isYes_(value) {
  if (value === true || value === 1) return true;
  var s = String(value == null ? "" : value).trim().toLowerCase();
  return s === "yes" || s === "true" || s === "1" || s === "on";
}

// A real consent timestamp (date optional time). This keeps the enrollment
// workflow working while rejecting placeholders like "pending" or "n/a".
function isConsentTimestamp_(value) {
  var m = /^(\d{4})-(\d{2})-(\d{2})(?:[ t](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?$/i.exec(value);
  if (!m) return false;
  var year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  var dt = new Date(year, month - 1, day);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) return false;
  if (m[4] != null) {
    var hh = Number(m[4]), mm = Number(m[5]), ss = m[6] == null ? 0 : Number(m[6]);
    if (hh > 23 || mm > 59 || ss > 59) return false;
  }
  return true;
}

// Consent is tracked as the timestamp the teacher accepted the face policy.
// Only explicitly recognised affirmative values or a real date are accepted.
// Blank, pending, n/a, withdrawn and any unknown value means consent is absent.
function isConsentValid_(value) {
  if (value === true) return true;
  if (value === false || value == null) return false;
  if (Object.prototype.toString.call(value) === "[object Date]") {
    return !isNaN(value.getTime());
  }
  if (typeof value === "number") return isFinite(value) && value > 0;
  var s = String(value).trim().toLowerCase();
  if (!s) return false;
  if (s === "yes" || s === "true" || s === "1" || s === "on" ||
    s === "accepted" || s === "granted" || s === "consented") return true;
  return isConsentTimestamp_(s);
}

// Returns a safe threshold, or null when the sheet holds an unusable value.
// A blank cell falls back to the safe default; anything non-numeric or outside
// the documented range is treated as invalid so marking fails closed.
function faceMatchThreshold_(cfg) {
  var raw = cfg ? cfg.FACE_MATCH_THRESHOLD : null;
  if (raw == null || String(raw).trim() === "") return FACE_THRESHOLD_DEFAULT;
  var n = Number(raw);
  if (!isFinite(n) || n < FACE_THRESHOLD_MIN || n > FACE_THRESHOLD_MAX) return null;
  return n;
}

function facesSheet_() {
  var ss = getSheet_();
  var sheet = ss.getSheetByName(SHEET_FACES);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_FACES);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(HEADERS_FACES);
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function findFaceRows_(sheet, teacherId) {
  var last = sheet.getLastRow();
  var out = [];
  if (last < 2) return out;
  var rows = sheet.getRange(2, 1, last - 1, HEADERS_FACES.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (normalizeId_(rows[i][0]) === teacherId) out.push({ row: i + 2, values: rows[i] });
  }
  return out;
}

function readFaceTemplate_(teacherId) {
  var sheet;
  try { sheet = facesSheet_(); } catch (e) { return null; }
  var matches = findFaceRows_(sheet, teacherId);
  if (matches.length === 0) return null;
  if (matches.length > 1) return { duplicate: true };
  var row = matches[0].values;
  var version = String(row[3] == null ? "" : row[3]).trim();
  var result = {
    version: version || FACE_TEMPLATE_VERSION,
    registeredAt: row[2],
    consentAt: row[4]
  };
  var raw = row[1];
  if (raw == null || raw === "") {
    result.invalid = true;
    return result;
  }
  if (Object.prototype.toString.call(raw) === "[object Array]") {
    result.descriptor = raw;
  } else {
    try { result.descriptor = JSON.parse(String(raw)); } catch (e2) {
      result.invalid = true;
    }
  }
  return result;
}

function normalizeDescriptor_(value) {
  if (!value) return null;
  var arr = value;
  if (typeof value === "string") {
    try { arr = JSON.parse(value); } catch (e) { return null; }
  }
  if (!Array.isArray(arr) || arr.length !== DESCRIPTOR_LENGTH) return null;
  var out = [];
  for (var i = 0; i < DESCRIPTOR_LENGTH; i++) {
    var n = arr[i];
    if (typeof n !== "number" || !isFinite(n)) return null;
    if (n < -DESCRIPTOR_ABS_LIMIT || n > DESCRIPTOR_ABS_LIMIT) return null;
    out.push(n);
  }
  return out;
}

function euclideanDistance_(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return null;
  var sum = 0;
  for (var i = 0; i < a.length; i++) {
    var d = Number(a[i]) - Number(b[i]);
    sum += d * d;
  }
  return Math.sqrt(sum);
}

// Server-side check of the evidence the client sends with a mark request.
// NOTE: liveness happens on the phone and cannot be verified here. This only
// compares a descriptor vector against the enrolled template. It is a deterrent
// and an audit trail, not strong authentication.
function verifyMarkEvidence_(teacherId, payload, cfg) {
  // GPS evidence is always required, independent of the face/Wi-Fi flags.
  var gps = verifyGpsEvidence_(payload, cfg);
  if (!gps.ok) return gps;

  if (isYes_(cfg.REQUIRE_FACE)) {
    var face = verifyFaceEvidence_(teacherId, payload, cfg);
    if (!face.ok) return face;
  }
  if (isYes_(cfg.REQUIRE_WIFI)) {
    var wifi = verifyWifiEvidence_(teacherId, payload, cfg);
    if (!wifi.ok) return wifi;
  }
  return { ok: true };
}

// Genuine server-side Wi-Fi verification.
//
// The browser never proves its own SSID/IP/MAC. Instead it fetches a token from
// the gateway (a Cloudflare Worker) which reads the real TCP source IP from
// CF-Connecting-IP and only mints a token when that public IP is on the
// configurable allowlist. The token is HMAC-signed with a secret that never
// reaches the browser, bound to the teacher ID, time-limited, and single-use.
// A caller that hits this Apps Script write endpoint directly cannot mint a
// valid token, so the check cannot be bypassed.
//
// Fails closed: a missing server secret rejects every mark while REQUIRE_WIFI
// is on, rather than silently allowing it.
function verifyWifiEvidence_(teacherId, payload, cfg) {
  var secret = "";
  try {
    var props = PropertiesService.getScriptProperties();
    secret = props.getProperty("WIFI_TOKEN_SECRET") || "";
  } catch (e) {
    secret = "";
  }
  if (!secret) {
    return { ok: false, code: "WIFI_NOT_CONFIGURED", error: "College Wi-Fi verification is not configured on the server. Please contact the administrator." };
  }
  var token = payload ? payload.wifiToken : null;
  if (token == null || typeof token !== "string" || token === "") {
    return { ok: false, code: "WIFI_TOKEN_REQUIRED", error: "Please connect to the college Wi-Fi and verify it before marking attendance." };
  }
  var parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return wifiTokenInvalid_();

  var expected = hmacSha256B64Url_(parts[0], secret);
  if (!constantTimeEqual_(expected, parts[1])) return wifiTokenInvalid_();

  var claims = null;
  try {
    var bytes = b64UrlDecodeToBytes_(parts[0]);
    claims = JSON.parse(Utilities.newBlob(bytes).getDataAsString());
  } catch (e2) {
    return wifiTokenInvalid_();
  }
  if (!claims || claims.v !== 1 || !claims.nonce) return wifiTokenInvalid_();
  if (normalizeId_(claims.tid) !== normalizeId_(teacherId)) {
    return { ok: false, code: "WIFI_TOKEN_WRONG_TEACHER", error: "The Wi-Fi verification does not match this Teacher ID. Please verify the college Wi-Fi again." };
  }

  var nowSec = Math.floor(new Date().getTime() / 1000);
  if (typeof claims.iat !== "number" || typeof claims.exp !== "number") return wifiTokenInvalid_();
  if (claims.exp < nowSec) {
    return { ok: false, code: "WIFI_TOKEN_EXPIRED", error: "Wi-Fi verification expired. Please verify the college Wi-Fi again." };
  }
  if (claims.iat - nowSec > 300) return wifiTokenInvalid_();

  var maxTtl = wifiTokenMaxTtl_(cfg);
  if (claims.exp - claims.iat > maxTtl + 30) return wifiTokenInvalid_();

  var ttl = Math.max(1, Math.min(claims.exp - nowSec, 900));
  var cache = CacheService.getScriptCache();
  var nonceKey = "WIFI_NONCE_" + claims.nonce;
  if (cache.get(nonceKey)) {
    return { ok: false, code: "WIFI_TOKEN_REPLAYED", error: "This Wi-Fi verification was already used. Please verify the college Wi-Fi again." };
  }
  cache.put(nonceKey, "1", ttl);
  return { ok: true, ip: claims.ip || null };
}

function wifiTokenInvalid_() {
  return { ok: false, code: "WIFI_TOKEN_INVALID", error: "The Wi-Fi verification token is invalid. Please verify the college Wi-Fi again." };
}

function wifiTokenMaxTtl_(cfg) {
  var raw = cfg ? cfg.WIFI_TOKEN_TTL_S : null;
  var n = Number(raw);
  if (raw == null || raw === "" || !isFinite(n) || n <= 0) return 120;
  return Math.min(Math.max(n, 30), 900);
}

function hmacSha256B64Url_(message, secret) {
  var sig = Utilities.computeHmacSha256Signature(String(message), String(secret));
  return b64UrlEncodeBytes_(sig);
}

function b64UrlEncodeBytes_(bytes) {
  return Utilities.base64Encode(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function b64UrlDecodeToBytes_(value) {
  var s = String(value).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4 !== 0) s += "=";
  return Utilities.base64Decode(s);
}

function constantTimeEqual_(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// Reports which active teachers do not yet have a usable face template. Run
// from the Apps Script editor before activating global face enforcement
// (REQUIRE_FACE=yes). This function never changes Config or any sheet.
function getFaceEnrollmentCoverage() {
  var sheet = teachersSheet_();
  if (!sheet) return { ok: false, total: 0, enrolled: 0, missing: [], invalid: [] };
  var last = sheet.getLastRow();
  if (last < 2) return { ok: false, total: 0, enrolled: 0, missing: [], invalid: [] };
  var rows = sheet.getRange(2, 1, last - 1, HEADERS_TEACHERS.length).getValues();
  var total = 0;
  var missing = [];
  var invalid = [];
  for (var i = 0; i < rows.length; i++) {
    if (!isActive_(rows[i][2])) continue;
    var id = normalizeId_(rows[i][0]);
    if (!id) continue;
    total++;
    var stored = readFaceTemplate_(id);
    if (!stored) {
      missing.push(id);
      continue;
    }
    var usable = !stored.duplicate && !stored.invalid &&
      isConsentValid_(stored.consentAt) &&
      String(stored.version) === FACE_TEMPLATE_VERSION &&
      !!normalizeDescriptor_(stored.descriptor);
    if (!usable) invalid.push(id);
  }
  return {
    ok: total > 0 && missing.length === 0 && invalid.length === 0,
    total: total,
    enrolled: total - missing.length - invalid.length,
    missing: missing,
    invalid: invalid
  };
}

// Face-only evidence check used by normal attendance and by the local test action.
// It performs the same consent, template validation and Euclidean distance matching
// as normal attendance. It never writes Attendance or Leaves records.
function verifyFaceEvidence_(teacherId, payload, cfg) {
  var stored = readFaceTemplate_(teacherId);
  if (!stored) {
    return { ok: false, code: "FACE_NOT_ENROLLED", error: "Your face is not registered yet. Please contact the administrator to enroll." };
  }
  if (stored.duplicate) {
    return { ok: false, code: "FACE_TEMPLATE_DUPLICATE", error: "Multiple face records exist for this Teacher ID. Please contact the administrator to remove the duplicate before marking attendance." };
  }
  if (!isConsentValid_(stored.consentAt)) {
    return { ok: false, code: "FACE_CONSENT_REQUIRED", error: "Face verification is not allowed because consent is missing or has been withdrawn. Please contact the administrator." };
  }
  if (String(stored.version) !== FACE_TEMPLATE_VERSION) {
    return { ok: false, code: "FACE_TEMPLATE_UNSUPPORTED", error: "Your face template is an unsupported version. Please ask the administrator to re-enroll your face." };
  }
  if (stored.invalid) {
    return { ok: false, code: "FACE_TEMPLATE_INVALID", error: "Your stored face template is invalid. Please ask the administrator to re-enroll your face." };
  }
  var template = normalizeDescriptor_(stored.descriptor);
  if (!template) {
    return { ok: false, code: "FACE_TEMPLATE_INVALID", error: "Your stored face template is invalid. Please ask the administrator to re-enroll your face." };
  }
  var threshold = faceMatchThreshold_(cfg);
  if (threshold == null) {
    return { ok: false, code: "FACE_CONFIG_INVALID", error: "Face verification is not configured correctly on the server. Please contact the administrator." };
  }
  if (payload.descriptor == null || payload.descriptor === "") {
    return { ok: false, code: "FACE_REQUIRED", error: "Face verification is required. Please try again." };
  }
  var probe = normalizeDescriptor_(payload.descriptor);
  if (!probe) {
    return { ok: false, code: "INVALID_DESCRIPTOR", error: "The face data received was invalid. Please try the face check again." };
  }
  var distance = euclideanDistance_(template, probe);
  if (distance == null || distance > threshold) {
    return { ok: false, code: "FACE_MISMATCH", error: "Face verification failed. Please try again.", distance: distance, threshold: threshold, match: false };
  }
  return { ok: true, distance: distance, threshold: threshold, match: true };
}

function enrollmentTokenKey_(token) {
  return "ENROLL_" + String(token == null ? "" : token).trim();
}

function enrollmentAttemptKey_(token) {
  return "ENROLL_ATTEMPT_" + String(token == null ? "" : token).trim();
}

function enrollmentTokenMatches_(token, teacherId) {
  if (!token) return false;
  try {
    var bound = CacheService.getScriptCache().get(enrollmentTokenKey_(token));
    if (!bound) return false;
    var text = String(bound);
    if (text.indexOf("USED:") === 0) return false;
    return normalizeId_(text) === teacherId;
  } catch (e) {
    return false;
  }
}

function readEnrollmentAttempt_(token) {
  if (!token) return null;
  try {
    var raw = CacheService.getScriptCache().get(enrollmentAttemptKey_(token));
    if (!raw) return null;
    var obj = JSON.parse(String(raw));
    if (!obj || !obj.teacherId || !obj.stamp) return null;
    return obj;
  } catch (e) {
    return null;
  }
}

function writeEnrollmentAttempt_(token, teacherId, stamp) {
  if (!token) return;
  try {
    CacheService.getScriptCache().put(enrollmentAttemptKey_(token),
      JSON.stringify({ teacherId: teacherId, stamp: stamp }), ENROLL_TOKEN_TTL_SECONDS);
  } catch (e) { /* best effort; the token itself is the authority */ }
}

function clearEnrollmentAttempt_(token) {
  if (!token) return;
  try { CacheService.getScriptCache().remove(enrollmentAttemptKey_(token)); } catch (e) { /* ignore */ }
}

function sameEnrollmentStamp_(value, stamp) {
  if (value == null || stamp == null) return false;
  if (Object.prototype.toString.call(value) === "[object Date]" && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, TIMEZONE, "yyyy-MM-dd HH:mm:ss") === String(stamp);
  }
  return String(value).trim() === String(stamp);
}

// Retire the token by removing it. If removal fails, overwrite it with a
// non-matching marker so the same link cannot enroll again. Only report success
// when one of those operations was verified.
function retireEnrollmentToken_(token, teacherId) {
  if (!token) return { retired: false, method: "not_valid" };
  var key = enrollmentTokenKey_(token);
  try {
    var cache = CacheService.getScriptCache();
    cache.remove(key);
    try {
      if (!cache.get(key)) return { retired: true, method: "removed" };
    } catch (e) { /* fall through to the marker */ }
  } catch (e) { /* fall through to the marker */ }
  try {
    var markerCache = CacheService.getScriptCache();
    markerCache.put(key, "USED:" + teacherId, ENROLL_TOKEN_TTL_SECONDS);
    var after = markerCache.get(key);
    if (after && String(after).indexOf("USED:") === 0) {
      return { retired: true, method: "invalidated" };
    }
  } catch (e2) { /* failed */ }
  return { retired: false, method: "failed" };
}

// Kept for callers that only need a boolean.
function consumeEnrollmentToken_(token, teacherId) {
  return retireEnrollmentToken_(token, teacherId).retired;
}

function enrollmentSavedResponse_(teacherId, registeredAt, retirement, extra) {
  var res = {
    ok: true,
    teacherId: teacherId,
    registeredAt: registeredAt,
    templateSaved: true,
    tokenRetired: !!retirement.retired,
    tokenRetirement: retirement.method
  };
  if (extra) {
    for (var k in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, k)) res[k] = extra[k];
    }
  }
  if (!res.tokenRetired) {
    res.warning = "The face template was saved, but the enrollment token could not be retired. Please ask the administrator to revoke or replace it.";
  }
  return res;
}

// Local-test-only endpoint: verifies a captured face descriptor against the
// registered template using the same checks as normal attendance, but never
// writes Attendance or Leaves records. Disabled unless ENABLE_FACE_TEST is "yes"
// so the live attendance endpoint never exposes a face-matching oracle. Enable it
// only on a separately deployed test backend copy.
function handleTestFaceMatch_(payload) {
  var cfg = readConfig_();
  if (!isYes_(cfg.ENABLE_FACE_TEST)) {
    // Refuse before any teacher lookup so the disabled endpoint leaks nothing.
    return { ok: false, error: "Face testing is not enabled on this server." };
  }

  var teacherId = normalizeId_(payload.teacherId);
  if (!teacherId) return { ok: false, error: "Please provide the Teacher ID." };

  var teacher = findTeacher_(teacherId);
  if (!teacher) return { ok: false, error: "Teacher ID not found." };
  if (!teacher.active) return { ok: false, error: "This Teacher ID is inactive." };

  var face = verifyFaceEvidence_(teacherId, payload, cfg);
  var threshold = faceMatchThreshold_(cfg);
  var base = {
    ok: true,
    action: "testFaceMatch",
    teacherId: teacher.teacherId,
    name: teacher.name,
    threshold: face.threshold != null ? face.threshold : threshold,
    distance: face.distance == null ? null : face.distance,
    match: face.match === true,
    attendanceWritten: false
  };

  if (face.ok === true) {
    base.result = "MATCH";
    base.message = "MATCH: face matches the registered template.";
    return base;
  }
  if (face.code === "FACE_MISMATCH") {
    base.result = "NO_MATCH";
    base.code = face.code;
    base.message = "NO MATCH: face does not match the registered template.";
    return base;
  }
  return {
    ok: false,
    action: "testFaceMatch",
    teacherId: teacher.teacherId,
    name: teacher.name,
    threshold: face.threshold != null ? face.threshold : threshold,
    distance: face.distance == null ? null : face.distance,
    match: false,
    attendanceWritten: false,
    code: face.code,
    error: face.error || "Face test failed."
  };
}

function handleEnrollFace_(payload) {
  var teacherId = normalizeId_(payload.teacherId);
  if (!teacherId) return { ok: false, error: "Please provide the Teacher ID." };
  var teacher = findTeacher_(teacherId);
  if (!teacher) return { ok: false, error: "Teacher ID not found." };
  if (!teacher.active) return { ok: false, error: "This Teacher ID is inactive." };
  if (payload.consent !== true) {
    return { ok: false, error: "Consent is required before face registration." };
  }
  var descriptor = normalizeDescriptor_(payload.descriptor);
  if (!descriptor) {
    return { ok: false, code: "INVALID_DESCRIPTOR", error: "A valid 128-value face capture was not received." };
  }
  var requestedVersion = String(
    payload.templateVersion == null || payload.templateVersion === ""
      ? FACE_TEMPLATE_VERSION
      : payload.templateVersion
  ).trim();
  if (requestedVersion !== FACE_TEMPLATE_VERSION) {
    return { ok: false, code: "FACE_TEMPLATE_UNSUPPORTED", error: "Unsupported face template version. Please refresh the enrollment page and try again." };
  }
  // Validate the token without consuming it. It is retired only after the save
  // succeeds so a transient sheet error does not burn the enrollment link.
  if (!enrollmentTokenMatches_(payload.token, teacherId)) {
    return { ok: false, error: "This enrollment link is invalid, expired or already used." };
  }
  var priorAttempt = readEnrollmentAttempt_(payload.token);
  var sheet = facesSheet_();
  var matches = findFaceRows_(sheet, teacherId);
  if (matches.length > 1) {
    return { ok: false, code: "FACE_TEMPLATE_DUPLICATE", error: "Multiple face records already exist for this Teacher ID. Please ask the administrator to remove the duplicate before enrolling again.", templateSaved: false, tokenRetired: false, tokenRetirement: "not_attempted" };
  }
  var now = new Date();
  var stamp = Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd HH:mm:ss");
  var version = FACE_TEMPLATE_VERSION;
  var template = JSON.stringify(descriptor);

  // A retry after an ambiguous write may already have saved this attempt's row.
  // Recognise it by the attempt stamp and do not overwrite it.
  if (matches.length === 1 && priorAttempt &&
      normalizeId_(priorAttempt.teacherId) === teacherId &&
      sameEnrollmentStamp_(matches[0].values[2], priorAttempt.stamp)) {
    var already = retireEnrollmentToken_(payload.token, teacherId);
    if (already.retired) clearEnrollmentAttempt_(payload.token);
    return enrollmentSavedResponse_(teacherId, priorAttempt.stamp, already, { alreadySaved: true });
  }

  writeEnrollmentAttempt_(payload.token, teacherId, stamp);
  try {
    if (matches.length === 1) {
      sheet.getRange(matches[0].row, 1, 1, HEADERS_FACES.length).setValues([[teacherId, template, stamp, version, stamp]]);
    } else {
      sheet.appendRow([teacherId, template, stamp, version, stamp]);
    }
  } catch (e) {
    // Sheets may apply a write but still return an error. Reconcile before
    // asking the client to retry so a retry cannot create a duplicate row.
    var after = findFaceRows_(sheet, teacherId);
    if (after.length === 1 && sameEnrollmentStamp_(after[0].values[2], stamp)) {
      var recovered = retireEnrollmentToken_(payload.token, teacherId);
      if (recovered.retired) clearEnrollmentAttempt_(payload.token);
      return enrollmentSavedResponse_(teacherId, stamp, recovered, { recovered: true });
    }
    return { ok: false, code: "FACE_SAVE_FAILED", error: "The face template could not be saved. Your enrollment token is still valid, so please try again.", templateSaved: false, tokenRetired: false, tokenRetirement: "not_attempted" };
  }
  var retired = retireEnrollmentToken_(payload.token, teacherId);
  if (retired.retired) clearEnrollmentAttempt_(payload.token);
  return enrollmentSavedResponse_(teacherId, stamp, retired, null);
}

// Creates a one-time enrollment token for another teacher after checking that
// the caller is an active admin (ADMIN_TEACHER_IDS) and that the caller's face
// matches their enrolled template. The target teacher is only looked up after
// the admin passes, so an unauthenticated caller cannot enumerate teachers.
function handleCreateEnrollToken_(payload) {
  var cfg = readConfig_();
  var adminId = normalizeId_(payload.adminTeacherId);
  var targetId = normalizeId_(payload.targetTeacherId);
  if (!adminId) return { ok: false, error: "Enter the admin Teacher ID." };
  if (!targetId) return { ok: false, error: "Enter the Teacher ID to enroll." };

  var admins = adminTeacherIdSet_(cfg);
  var anyAdmin = false;
  for (var key in admins) {
    if (Object.prototype.hasOwnProperty.call(admins, key)) { anyAdmin = true; break; }
  }
  if (!anyAdmin) {
    return { ok: false, code: "ADMIN_ENROLL_NOT_CONFIGURED", error: "Admin enrollment is not configured. Add ADMIN_TEACHER_IDS to Config." };
  }
  if (!admins[adminId]) {
    return { ok: false, code: "ADMIN_AUTH_FAILED", error: "Admin verification failed. Check the admin Teacher ID and face." };
  }

  var admin = findTeacher_(adminId);
  if (!admin || !admin.active) {
    return { ok: false, code: "ADMIN_AUTH_FAILED", error: "Admin verification failed. Check the admin Teacher ID and face." };
  }

  // The exact face error is deliberately collapsed so this public action does
  // not reveal whether an admin ID is enrolled, has consent, or has a
  // duplicate/invalid template.
  var face = verifyFaceEvidence_(adminId, payload, cfg);
  if (face.ok !== true) {
    try { Logger.log("createEnrollToken admin check failed for " + adminId + ": " + face.code); } catch (e) { /* ignore */ }
    return { ok: false, code: "ADMIN_AUTH_FAILED", error: "Admin verification failed. Check the admin Teacher ID and face." };
  }

  var target = findTeacher_(targetId);
  if (!target) return { ok: false, code: "TEACHER_NOT_FOUND", error: "Teacher " + targetId + " was not found." };
  if (!target.active) return { ok: false, code: "TEACHER_INACTIVE", error: "This Teacher ID is inactive." };

  var token = mintEnrollmentToken_(targetId);
  return {
    ok: true,
    adminTeacherId: adminId,
    teacherId: targetId,
    token: token,
    expiresInSeconds: ENROLL_TOKEN_TTL_SECONDS
  };
}

function mintEnrollmentToken_(teacherId) {
  var cache = CacheService.getScriptCache();
  var token = Utilities.getUuid().replace(/-/g, "").slice(0, 12).toUpperCase();
  cache.put(enrollmentTokenKey_(token), teacherId, ENROLL_TOKEN_TTL_SECONDS);
  return token;
}

// Run this from the Apps Script editor to create a one-time enrollment token.
function createEnrollmentToken(teacherId) {
  var id = normalizeId_(teacherId);
  if (!id) throw new Error("Pass a Teacher ID, e.g. createEnrollmentToken('T001').");
  var teacher = findTeacher_(id);
  if (!teacher) throw new Error("Teacher " + id + " was not found in the Teachers sheet.");
  return mintEnrollmentToken_(id);
}

function getSheet_() {
  var id = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID");
  if (!id) throw new Error("SPREADSHEET_ID is not set. Run setup() from the Apps Script editor first.");
  return SpreadsheetApp.openById(id);
}

function teachersSheet_() { return getSheet_().getSheetByName(SHEET_TEACHERS); }
function attendanceSheet_() { return getSheet_().getSheetByName(SHEET_ATTENDANCE); }
function leaveSheet_() {
  var ss = getSheet_();
  var sheet = ss.getSheetByName(SHEET_LEAVE);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_LEAVE);
    if (sheet.getLastRow() === 0) {
      sheet.appendRow(HEADERS_LEAVE);
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}

function ensureSheet_(ss, name, headers) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) sheet = ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function seedConfig_(config) {
  var existing = {};
  var last = config.getLastRow();
  if (last >= 2) {
    var rows = config.getRange(2, 1, last - 1, 2).getValues();
    for (var i = 0; i < rows.length; i++) existing[String(rows[i][0])] = true;
  }
  for (var j = 0; j < CONFIG_DEFAULTS.length; j++) {
    if (!existing[CONFIG_DEFAULTS[j][0]]) config.appendRow(CONFIG_DEFAULTS[j]);
  }
}

function readConfig_() {
  var sheet = getSheet_().getSheetByName(SHEET_CONFIG);
  var cfg = {};
  for (var i = 0; i < CONFIG_DEFAULTS.length; i++) cfg[CONFIG_DEFAULTS[i][0]] = CONFIG_DEFAULTS[i][1];
  if (sheet && sheet.getLastRow() >= 2) {
    var range = sheet.getRange(2, 1, sheet.getLastRow() - 1, 2);
    var rows = range.getValues();
    var display = typeof range.getDisplayValues === "function" ? range.getDisplayValues() : null;
    for (var j = 0; j < rows.length; j++) {
      var key = String(rows[j][0]).trim();
      if (!key) continue;
      // A time cell read with getValues() comes back as a Date (Sheets stores
      // time-only values against the 1899-12-30 sentinel), and converting that
      // date back with the timezone can drift by a few minutes because of the
      // pre-1906 local-mean-time offset. The displayed text is what the admin
      // actually typed, so use it for LATE_AFTER and keep raw values elsewhere
      // (the coordinates must stay numeric).
      if (key === "LATE_AFTER") {
        var shown = display ? String(display[j][1]).trim() : "";
        cfg[key] = shown && minutesOfDay_(shown) != null ? shown : rows[j][1];
      } else {
        cfg[key] = rows[j][1];
      }
    }
  }
  cfg.RADIUS_M = Number(cfg.RADIUS_M) || 100;
  cfg.MAX_ACCURACY_M = Number(cfg.MAX_ACCURACY_M) || 150;
  cfg.COLLEGE_LAT = Number(cfg.COLLEGE_LAT);
  cfg.COLLEGE_LNG = Number(cfg.COLLEGE_LNG);
  return cfg;
}

function findTeacher_(teacherId) {
  var sheet = teachersSheet_();
  if (!sheet) throw new Error("Teachers sheet is missing. Run setup().");
  var last = sheet.getLastRow();
  if (last < 2) return null;
  var rows = sheet.getRange(2, 1, last - 1, HEADERS_TEACHERS.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (normalizeId_(rows[i][0]) === teacherId) {
      return {
        teacherId: teacherId,
        name: String(rows[i][1] || "").trim(),
        active: isActive_(rows[i][2])
      };
    }
  }
  return null;
}

function findAttendanceRow_(sheet, teacherId, dateStr) {
  var last = sheet.getLastRow();
  if (last < 2) return -1;
  var rows = sheet.getRange(2, 1, last - 1, 3).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (normalizeId_(rows[i][0]) === teacherId && dateKey_(rows[i][2]) === dateStr) {
      return i + 2;
    }
  }
  return -1;
}

function findLeaveRow_(sheet, teacherId, dateStr) {
  var last = sheet.getLastRow();
  if (last < 2) return -1;
  var rows = sheet.getRange(2, 1, last - 1, 3).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (normalizeId_(rows[i][0]) === teacherId && dateKey_(rows[i][2]) === dateStr) {
      return i + 2;
    }
  }
  return -1;
}

function dateKey_(value) {
  if (value === "" || value == null) return "";
  if (Object.prototype.toString.call(value) === "[object Date]" && !isNaN(value.getTime())) {
    return Utilities.formatDate(value, TIMEZONE, FMT_DATE);
  }
  var s = String(value).trim();
  var m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) {
    return m[1] + "-" + pad2_(m[2]) + "-" + pad2_(m[3]);
  }
  var parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    return Utilities.formatDate(parsed, TIMEZONE, FMT_DATE);
  }
  return s;
}

function pad2_(value) {
  var s = String(value);
  return s.length < 2 ? "0" + s : s;
}

function isActive_(value) {
  if (value === true || value === 1) return true;
  var s = String(value == null ? "" : value).trim().toLowerCase();
  if (!s) return true;
  return !(s === "no" || s === "false" || s === "0" || s === "inactive");
}

function normalizeId_(value) {
  return String(value == null ? "" : value).trim().toUpperCase();
}

// Accepts a comma/space/semicolon separated list of Teacher IDs in Config.
function adminTeacherIdSet_(cfg) {
  var raw = String(cfg && cfg.ADMIN_TEACHER_IDS != null ? cfg.ADMIN_TEACHER_IDS : "");
  var parts = raw.split(/[\s,;]+/);
  var ids = {};
  for (var i = 0; i < parts.length; i++) {
    var id = normalizeId_(parts[i]);
    if (id) ids[id] = true;
  }
  return ids;
}

function validateCoords_(lat, lng) {
  // Treat missing values as invalid before Number() can turn null/"" into 0.
  if (lat === "" || lat == null || lng === "" || lng == null) return null;
  var la = Number(lat);
  var lo = Number(lng);
  if (isNaN(la) || isNaN(lo)) return null;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return null;
  return { lat: la, lng: lo };
}

// Great-circle distance in metres. The backend calculates this itself so a
// client cannot skip the radius check by only pretending to be near campus.
function haversineMeters_(lat1, lng1, lat2, lng2) {
  var toRad = Math.PI / 180;
  var dLat = (lat2 - lat1) * toRad;
  var dLng = (lng2 - lng1) * toRad;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

// Server-side GPS evidence check. Client GPS can still be spoofed, so this is a
// deterrent and audit trail, not proof the teacher was physically on campus.
function verifyGpsEvidence_(payload, cfg) {
  var coords = validateCoords_(payload.lat, payload.lng);
  if (!coords) {
    return { ok: false, code: "INVALID_COORDS", error: "Unable to verify your location reading. Please try again." };
  }

  var rawAccuracy = payload.accuracy;
  if (rawAccuracy === "" || rawAccuracy == null) {
    return { ok: false, code: "GPS_ACCURACY_REQUIRED", error: "Your GPS accuracy was not sent. Please enable location services and try again." };
  }
  var accuracy = Number(rawAccuracy);
  if (!isFinite(accuracy) || accuracy <= 0) {
    return { ok: false, code: "GPS_ACCURACY_INVALID", error: "Your GPS accuracy reading is invalid. Please try again." };
  }
  var maxAccuracy = Number(cfg.MAX_ACCURACY_M);
  if (!isFinite(maxAccuracy) || maxAccuracy <= 0) maxAccuracy = 150;
  if (accuracy > maxAccuracy) {
    return {
      ok: false,
      code: "GPS_ACCURACY_TOO_LOW",
      error: "Your GPS signal is too weak (" + Math.round(accuracy) + " m). Move to an open area with a clear view of the sky and try again."
    };
  }

  var collegeLat = Number(cfg.COLLEGE_LAT);
  var collegeLng = Number(cfg.COLLEGE_LNG);
  if (!isFinite(collegeLat) || !isFinite(collegeLng)) {
    return { ok: false, code: "CAMPUS_NOT_CONFIGURED", error: "The college location is not configured. Please contact the administrator." };
  }
  var radius = Number(cfg.RADIUS_M);
  if (!isFinite(radius) || radius <= 0) radius = 100;

  var distance = haversineMeters_(coords.lat, coords.lng, collegeLat, collegeLng);
  if (!isFinite(distance)) {
    return { ok: false, code: "CAMPUS_NOT_CONFIGURED", error: "The college location is not configured. Please contact the administrator." };
  }
  if (distance > radius) {
    return {
      ok: false,
      code: "OUTSIDE_CAMPUS",
      error: "You are outside the college campus (" + Math.round(distance) + " m from the college). Attendance can only be marked on campus."
    };
  }
  return { ok: true, distanceM: Math.round(distance) };
}

function statusFor_(arrivalTime, lateAfter) {
  var arrival = minutesOfDay_(arrivalTime);
  var threshold = minutesOfDay_(lateAfter);
  if (arrival == null || threshold == null) return "On time";
  return arrival > threshold ? "Late" : "On time";
}

// Turns any of the shapes a Config/Attendance cell can come back as into
// minutes since midnight IST:
//   - "HH:mm" / "HH:mm:ss"                (plain text or a displayed cell)
//   - a Sheets time value, read back as a Date object (e.g. 1899-12-30T...)
//   - an ISO date-time string             (e.g. "1899-12-30T04:38:50.000Z")
//   - a day fraction 0..1                 (an unformatted Sheets time serial)
//   - a whole number 0..1440              (minutes since midnight)
// Returns null when the value cannot be understood, so status stays "On time".
function minutesOfDay_(value) {
  if (value === "" || value == null) return null;

  if (Object.prototype.toString.call(value) === "[object Date]") {
    if (isNaN(value.getTime())) return null;
    return hmToMinutes_(Utilities.formatDate(value, TIMEZONE, "HH:mm"));
  }

  if (typeof value === "number") return numericMinutes_(value);

  var s = String(value).trim();
  if (!s) return null;

  // A cell can also hand back a numeric serial or minutes as text.
  if (/^\d+(\.\d+)?$/.test(s)) return numericMinutes_(Number(s));

  // An ISO timestamp is a moment in time; read its IST wall clock.
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    var parsed = new Date(s);
    if (isNaN(parsed.getTime())) return null;
    return hmToMinutes_(Utilities.formatDate(parsed, TIMEZONE, "HH:mm"));
  }

  return hmToMinutes_(s);
}

function numericMinutes_(value) {
  if (!isFinite(value) || value < 0) return null;
  if (value < 1) return Math.round(value * 1440);
  if (value <= 1440) return Math.round(value);
  return null;
}

function hmToMinutes_(text) {
  var m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(text).trim());
  if (!m) return null;
  var h = Number(m[1]);
  var min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function minutesToTime_(minutes) {
  if (minutes == null) return null;
  return pad2_(Math.floor(minutes / 60)) + ":" + pad2_(minutes % 60);
}

function timeToMs_(value) {
  var m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(value == null ? "" : value).trim());
  if (!m) return null;
  return Number(m[1]) * 3600000 + Number(m[2]) * 60000 + Number(m[3] || 0) * 1000;
}

function hoursBetween_(arrivalTime, departureTime) {
  var a = timeToMs_(arrivalTime);
  var d = timeToMs_(departureTime);
  if (a == null || d == null || d < a) return "";
  return Math.round(((d - a) / 3600000) * 100) / 100;
}

function isWithinAllowedHours_(date) {
  var hour = Number(Utilities.formatDate(date, TIMEZONE, "HH"));
  var minute = Number(Utilities.formatDate(date, TIMEZONE, "mm"));
  if (isNaN(hour) || isNaN(minute)) return false;
  var total = hour * 60 + minute;
  var start = 8 * 60;
  var end = 15 * 60; // 3:00 PM
  return total >= start && total < end;
}

function todayStr_() {
  return Utilities.formatDate(new Date(), TIMEZONE, FMT_DATE);
}

function emptyToNull_(value) {
  if (value === "" || value == null) return null;
  return value;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function parsePayload_(e) {
  try {
    var raw = e && e.postData && e.postData.contents ? e.postData.contents : "";
    return raw ? JSON.parse(raw) : {};
  } catch (err) {
    throw new Error("Invalid request body.");
  }
}


/**
 * Creates a time-driven trigger to automatically mark teachers as Leave
 * if they haven't marked arrival/departure by 3:00 PM.
 * Run this once from the Apps Script editor after setup(). Re-running is safe:
 * it removes any earlier trigger for this job first, so no duplicates are made.
 */
function createAutoLeaveTrigger() {
  // Remove existing triggers for this function
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "autoMarkAbsentAsLeave") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  // Create the trigger safely after 3:00 PM IST. nearMinute() may fire up to
  // 15 minutes early, so 3:30 PM (3:15-3:45) guarantees the 3:00 PM cutoff has
  // already passed; otherwise an early run would see "within college hours" and
  // skip the whole day.
  ScriptApp.newTrigger("autoMarkAbsentAsLeave")
    .timeBased()
    .everyDays(1)
    .atHour(15)
    .nearMinute(30)
    .inTimezone(TIMEZONE)
    .create();
  return "Auto-leave trigger created for ~3:30 PM IST daily.";
}

/**
 * Automatically marks active teachers as Leave if they have no attendance
 * and no leave record for today. Run by time-driven trigger.
 */
function autoMarkAbsentAsLeave() {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(LOCK_WAIT_MS);
  } catch (err) {
    return;
  }
  try {
    var now = new Date();
    // Only auto-mark after the 3:00 PM IST cutoff. Checking the cutoff directly
    // (instead of "is within 8-3") also stops a manual run at, say, 2 AM from
    // marking a brand-new day as Leave.
    var istMinutes = Number(Utilities.formatDate(now, TIMEZONE, "HH")) * 60 +
      Number(Utilities.formatDate(now, TIMEZONE, "mm"));
    if (isNaN(istMinutes) || istMinutes < 15 * 60) {
      return;
    }

    var teachersSheet = teachersSheet_();
    if (!teachersSheet) return;
    var lastT = teachersSheet.getLastRow();
    if (lastT < 2) return;

    var attendanceSheet = attendanceSheet_();
    var leaveSheet = leaveSheet_();
    var today = todayStr_();
    var timeStr = Utilities.formatDate(now, TIMEZONE, FMT_TIME);
    var markedAt = Utilities.formatDate(now, TIMEZONE, "yyyy-MM-dd HH:mm:ss");

    var teacherRows = teachersSheet.getRange(2, 1, lastT - 1, HEADERS_TEACHERS.length).getValues();
    for (var i = 0; i < teacherRows.length; i++) {
      var t = teacherRows[i];
      var teacherId = normalizeId_(t[0]);
      if (!teacherId) continue;
      if (!isActive_(t[2])) continue;

      // Skip if already on leave
      if (findLeaveRow_(leaveSheet, teacherId, today) >= 0) continue;

      // Skip if they have marked arrival (and/or departure) - don't mark as leave
      var attRow = findAttendanceRow_(attendanceSheet, teacherId, today);
      if (attRow >= 0) {
        var values = attendanceSheet.getRange(attRow, 1, 1, HEADERS_ATTENDANCE.length).getValues()[0];
        if (emptyToNull_(values[3]) || emptyToNull_(values[4])) {
          continue;
        }
        // Has attendance row but no arrival/departure - treat as absent, mark leave
        var teacherName2 = String(t[1] || "").trim();
        try {
          leaveSheet.appendRow([teacherId, teacherName2, today, timeStr, markedAt]);
        } catch (e) {
          leaveSheet = leaveSheet_();
          leaveSheet.appendRow([teacherId, teacherName2, today, timeStr, markedAt]);
        }
        attendanceSheet.getRange(attRow, 10).setValue("Leave");
        continue;
      }

      // No attendance record and no leave - mark as leave
      var teacherName = String(t[1] || "").trim();
      try {
        leaveSheet.appendRow([teacherId, teacherName, today, timeStr, markedAt]);
      } catch (e) {
        leaveSheet = leaveSheet_();
        leaveSheet.appendRow([teacherId, teacherName, today, timeStr, markedAt]);
      }
    }
  } finally {
    try { lock.releaseLock(); } catch (ignore) {}
  }
}

function checkFaceCoverage() {
  var result = getFaceEnrollmentCoverage();
  Logger.log(JSON.stringify(result, null, 2));
}

function runEnrollmentToken() {
  var token = createEnrollmentToken("T007");
  Logger.log("Token: " + token);
}
