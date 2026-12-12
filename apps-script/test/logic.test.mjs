import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(here, "..", "Code.gs"), "utf8");

function fmtPart(date, tz, type) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(date);
  return parts.find((p) => p.type === type).value;
}

function formatDateMock(date, tz, fmt) {
  const y = fmtPart(date, tz, "year");
  const m = fmtPart(date, tz, "month");
  const d = fmtPart(date, tz, "day");
  const hh = fmtPart(date, tz, "hour");
  const mm = fmtPart(date, tz, "minute");
  const ss = fmtPart(date, tz, "second");
  if (fmt === "yyyy-MM-dd") return `${y}-${m}-${d}`;
  if (fmt === "HH:mm:ss") return `${hh}:${mm}:${ss}`;
  if (fmt === "HH:mm") return `${hh}:${mm}`;
  if (fmt === "HH") return hh;
  if (fmt === "mm") return mm;
  if (fmt === "H") return String(parseInt(hh, 10));
  if (fmt === "m") return String(parseInt(mm, 10));
  throw new Error("Unsupported format in mock: " + fmt);
}

class MockSheet {
  constructor(name, data) {
    this.name = name;
    this.data = data.map((r) => r.slice());
    this.failNextWrite = false;
    this.partialWriteNext = null;
  }
  getName() { return this.name; }
  getSheetId() { return 1; }
  getLastRow() { return this.data.length; }
  clearContents() { this.data = []; }
  clearFormats() { return this; }
  setFrozenRows() { return this; }
  autoResizeColumns() { return this; }
  deleteRow(row) { this.data.splice(row - 1, 1); return this; }
  appendRow(row) {
    if (this.failNextWrite) { this.failNextWrite = false; throw new Error("simulated write failure"); }
    var partial = this.partialWriteNext;
    this.partialWriteNext = null;
    this.data.push(partial === "truncated" ? [row[0]] : row.slice());
    if (partial) throw new Error("simulated partial write failure");
  }
  getRange(row, col, numRows, numCols) {
    const h = numRows == null ? 1 : numRows;
    const w = numCols == null ? 1 : numCols;
    const sheet = this;
    const chain = { merge() { return chain; }, setFontWeight() { return chain; }, setFontSize() { return chain; }, setHorizontalAlignment() { return chain; }, setBorder() { return chain; } };
    return {
      getValues() {
        const out = [];
        for (let i = 0; i < h; i++) {
          const src = sheet.data[row - 1 + i] || [];
          out.push(src.slice(col - 1, col - 1 + w).concat(Array(Math.max(0, w - src.length + col - 1)).fill("")));
        }
        return out;
      },
      getValue() { return this.getValues()[0][0]; },
      getDisplayValues() {
        const out = [];
        for (let i = 0; i < h; i++) {
          const src = sheet.data[row - 1 + i] || [];
          const line = [];
          for (let j = 0; j < w; j++) {
            const v = src[col - 1 + j];
            if (v == null) line.push("");
            else if (Object.prototype.toString.call(v) === "[object Date]") {
              line.push(formatDateMock(v, "Asia/Kolkata", "HH:mm:ss"));
            } else line.push(String(v));
          }
          out.push(line);
        }
        return out;
      },
      setValue(v) {
        if (!sheet.data[row - 1]) sheet.data[row - 1] = [];
        sheet.data[row - 1][col - 1] = v;
        return chain;
      },
      setValues(vals) {
        if (sheet.failNextWrite) { sheet.failNextWrite = false; throw new Error("simulated write failure"); }
        var partial = sheet.partialWriteNext;
        sheet.partialWriteNext = null;
        if (partial === "truncated") {
          if (!sheet.data[row - 1]) sheet.data[row - 1] = [];
          sheet.data[row - 1][col - 1] = vals[0][0];
        } else {
          vals.forEach((r, i) => {
            r.forEach((v, j) => {
              if (!sheet.data[row - 1 + i]) sheet.data[row - 1 + i] = [];
              sheet.data[row - 1 + i][col - 1 + j] = v;
            });
          });
        }
        if (partial) throw new Error("simulated partial write failure");
        return chain;
      },
      merge() { return chain; },
      setFontWeight() { return chain; },
      setFontSize() { return chain; },
      setHorizontalAlignment() { return chain; },
      setBorder() { return chain; }
    };
  }
}

function makeContext({ nowIso, teachers, attendance, config, leaves, scriptProps }) {
  let nowMs = new Date(nowIso).getTime();
  const props = Object.assign(
    { SPREADSHEET_ID: "SPREAD123", WIFI_TOKEN_SECRET: "test-wifi-secret" },
    scriptProps || {}
  );
  const sheets = {
    Teachers: new MockSheet("Teachers", teachers),
    Attendance: new MockSheet("Attendance", attendance),
    Config: new MockSheet("Config", config),
    Leaves: new MockSheet("Leaves", leaves || [["Teacher ID", "Teacher Name", "Date", "Leave Time", "Marked At"]])
  };
  const lock = {
    waitCalls: 0,
    releaseCalls: 0,
    waitLock() { this.waitCalls++; },
    releaseLock() { this.releaseCalls++; }
  };

  class MockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [nowMs])); }
    static now() { return nowMs; }
  }

  const cacheStore = new Map();
  const cacheFail = { remove: false, put: false };
  const triggers = [];
  const ctx = {
    console,
    Date: MockDate,
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty: (k) => (Object.prototype.hasOwnProperty.call(props, k) ? props[k] : null),
          setProperty: (k, v) => { props[k] = v; }
        };
      }
    },
    CacheService: {
      getScriptCache() {
        return {
          get: (k) => {
            const entry = cacheStore.get(k);
            if (!entry) return null;
            if (entry.expiresAt && MockDate.now() > entry.expiresAt) {
              cacheStore.delete(k);
              return null;
            }
            return entry.value;
          },
          put: (k, v, ttlSeconds) => {
            if (cacheFail.put && String(k).indexOf("ENROLL_ATTEMPT_") !== 0) {
              cacheFail.put = false;
              throw new Error("simulated cache put failure");
            }
            const expiresAt = ttlSeconds ? MockDate.now() + ttlSeconds * 1000 : 0;
            cacheStore.set(k, { value: v, expiresAt });
          },
          remove: (k) => {
            if (cacheFail.remove) { cacheFail.remove = false; throw new Error("simulated cache remove failure"); }
            cacheStore.delete(k);
          }
        };
      }
    },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: (t) => {
        const i = triggers.indexOf(t);
        if (i >= 0) triggers.splice(i, 1);
      },
      newTrigger: (handler) => {
        const builder = {
          timeBased() { return builder; },
          everyDays() { return builder; },
          everyHours() { return builder; },
          atHour() { return builder; },
          nearMinute() { return builder; },
          inTimezone() { return builder; },
          create() {
            const trigger = { handler, getHandlerFunction() { return handler; } };
            triggers.push(trigger);
            return trigger;
          }
        };
        return builder;
      }
    },
    SpreadsheetApp: {
      openById: () => ({
        getSheetByName: (name) => sheets[name] || null,
        insertSheet: (name) => { sheets[name] = new MockSheet(name, []); return sheets[name]; },
        getUrl: () => "https://example.invalid/sheet",
        getSheetId: () => 1
      })
    },
    LockService: { getScriptLock: () => lock },
    Utilities: {
      formatDate(date, tz, pattern) {
        if (pattern === "yyyy-MM-dd HH:mm:ss") {
          return formatDateMock(date, tz, "yyyy-MM-dd") + " " + formatDateMock(date, tz, "HH:mm:ss");
        }
        return formatDateMock(date, tz, pattern);
      },
      getUuid() { return "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"; },
      base64Encode(data) {
        const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
        return buf.toString("base64");
      },
      base64Decode(str) {
        return Array.from(Buffer.from(String(str), "base64"));
      },
      computeHmacSha256Signature(value, key) {
        const msg = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
        const k = typeof key === "string" ? Buffer.from(key, "utf8") : Buffer.from(key);
        return Array.from(crypto.createHmac("sha256", k).update(msg).digest());
      },
      newBlob(bytes) {
        return { getDataAsString: () => Buffer.from(bytes).toString("utf8") };
      }
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput(text) {
        return { setMimeType() { return this; }, getContent: () => text };
      }
    },
    _sheets: sheets,
    _lock: lock,
    _cacheFail: cacheFail,
    _triggers: triggers,
    _advance(ms) { nowMs += ms; }
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}

function post(ctx, payload) {
  const out = ctx.doPost({ postData: { contents: JSON.stringify(payload) } });
  return JSON.parse(out.getContent());
}

// The real client always sends a GPS accuracy with a mark request. Tests that
// are not specifically about GPS get a realistic value; GPS tests can use
// post() to send exact (or missing) evidence.
function call(ctx, payload) {
  const body = Object.assign({}, payload);
  if (body.action === "mark" && body.accuracy === undefined) body.accuracy = 25;
  return post(ctx, body);
}

function b64url(buf) {
  return Buffer.from(buf)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

// Mirrors the Cloudflare Worker's token format: base64url(claimsJSON).HMAC.
function mintWifiToken(secret, claims) {
  const payload = b64url(Buffer.from(JSON.stringify(claims), "utf8"));
  const sig = b64url(crypto.createHmac("sha256", secret).update(payload, "utf8").digest());
  return payload + "." + sig;
}

function nowSec(ctx) {
  return Math.floor(ctx.Date.now() / 1000);
}

function validWifiClaims(ctx, tid) {
  const iat = nowSec(ctx);
  return {
    v: 1,
    tid,
    ip: "203.0.113.7",
    iat,
    exp: iat + 120,
    nonce: "n" + Math.random().toString(16).slice(2, 12)
  };
}

const TEACHERS = [
  ["Teacher ID", "Teacher Name", "Active"],
  ["T001", "Dr Asha Sharma", "yes"],
  ["T002", "Mr Bilal Ahmad", "no"],
  ["T003", "Ms Chitra Devi", "TRUE"]
];

const ATTENDANCE_HEADER = [
  "Teacher ID", "Teacher Name", "Date", "Arrival Time", "Departure Time",
  "Arrival Latitude", "Arrival Longitude", "Departure Latitude", "Departure Longitude",
  "Status", "Hours Worked"
];

const CONFIG_SHEET = [
  ["Key", "Value"],
  ["COLLEGE_LAT", 32.7],
  ["COLLEGE_LNG", 75.3],
  ["RADIUS_M", 100],
  ["LATE_AFTER", "10:00"],
  ["MAX_ACCURACY_M", 150]
];

// Sheets turns a typed "10:00" into a time value. getValues() can hand it back
// as a Date object (time-only cells carry the 1899-12-30 sentinel date) or, if
// the cell ended up as text, as an ISO timestamp. Both mean 10:00 IST.
// 1899-12-30T04:38:50Z is how 10:00 is stored: Asia/Kolkata was UTC+5:21:10
// (local mean time) before 1906, not UTC+5:30.
const CONFIG_SHEET_DATE_THRESHOLD = [
  ["Key", "Value"],
  ["COLLEGE_LAT", 32.7],
  ["COLLEGE_LNG", 75.3],
  ["RADIUS_M", 100],
  ["LATE_AFTER", new Date("1899-12-30T04:38:50.000Z")],
  ["MAX_ACCURACY_M", 150]
];

const CONFIG_SHEET_ISO_THRESHOLD = [
  ["Key", "Value"],
  ["COLLEGE_LAT", 32.7],
  ["COLLEGE_LNG", 75.3],
  ["RADIUS_M", 100],
  ["LATE_AFTER", "1899-12-30T04:38:50.000Z"],
  ["MAX_ACCURACY_M", 150]
];

const CONFIG_SHEET_SERIAL_THRESHOLD = [
  ["Key", "Value"],
  ["COLLEGE_LAT", 32.7],
  ["COLLEGE_LNG", 75.3],
  ["RADIUS_M", 100],
  ["LATE_AFTER", 10 / 24],
  ["MAX_ACCURACY_M", 150]
];

function fresh(overrides = {}) {
  return makeContext({
    nowIso: overrides.nowIso || "2026-10-21T08:59:30+05:30",
    teachers: overrides.teachers || TEACHERS,
    attendance: overrides.attendance || [ATTENDANCE_HEADER.slice()],
    config: overrides.config || CONFIG_SHEET,
    leaves: overrides.leaves,
    scriptProps: overrides.scriptProps
  });
}

test("config endpoint returns college settings including the late threshold", () => {
  const ctx = fresh();
  const res = call(ctx, { action: "config" });
  assert.equal(res.ok, true);
  assert.equal(res.collegeLat, 32.7);
  assert.equal(res.radiusM, 100);
  assert.equal(res.lateAfter, "10:00");
});

test("config endpoint normalises a Date-typed late threshold", () => {
  const ctx = fresh({ config: CONFIG_SHEET_DATE_THRESHOLD });
  const res = call(ctx, { action: "config" });
  assert.equal(res.ok, true);
  assert.equal(res.lateAfter, "10:00");
  assert.equal(res.maxAccuracyM, 150);
});

test("config endpoint normalises an ISO late threshold", () => {
  const ctx = fresh({ config: CONFIG_SHEET_ISO_THRESHOLD });
  assert.equal(call(ctx, { action: "config" }).lateAfter, "10:00");
});

test("config endpoint reports no threshold when the value is unreadable", () => {
  const ctx = fresh({
    config: [
      ["Key", "Value"],
      ["COLLEGE_LAT", 32.7],
      ["COLLEGE_LNG", 75.3],
      ["RADIUS_M", 100],
      ["LATE_AFTER", "not a time"],
      ["MAX_ACCURACY_M", 150]
    ]
  });
  assert.equal(call(ctx, { action: "config" }).lateAfter, null);
});

test("setup keeps the LATE_AFTER row and seeds it when missing", () => {
  const ctx = fresh();
  ctx.setup("SPREAD123");
  const entries = ctx._sheets.Config.data.slice(1).map((row) => [String(row[0]).trim(), row[1]]);
  const late = entries.find(([key]) => key === "LATE_AFTER");
  assert.ok(late, "LATE_AFTER row must survive setup()");
  assert.equal(late[1], "10:00");
  assert.equal(ctx._sheets.Teachers.data.length, TEACHERS.length, "teachers must not be touched");

  const blank = fresh({ config: [["Key", "Value"]] });
  blank.setup("SPREAD123");
  const keys = blank._sheets.Config.data.slice(1).map((row) => String(row[0]).trim());
  assert.ok(keys.includes("LATE_AFTER"), "setup() must seed LATE_AFTER on a new sheet");
});

test("identify accepts active teacher, rejects unknown and inactive", () => {
  const ctx = fresh();
  assert.deepEqual(call(ctx, { action: "identify", teacherId: "t001" }), {
    ok: true, teacherId: "T001", name: "Dr Asha Sharma"
  });
  assert.equal(call(ctx, { action: "identify", teacherId: "X999" }).ok, false);
  const inactive = call(ctx, { action: "identify", teacherId: "T002" });
  assert.equal(inactive.ok, false);
  assert.match(inactive.error, /inactive/i);
});

test("arrival creates one row with On time status", () => {
  const ctx = fresh();
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7001, lng: 75.3001
  });
  assert.equal(res.ok, true);
  assert.equal(res.time, "08:59:30");
  const rows = ctx._sheets.Attendance.data;
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], "T001");
  assert.equal(rows[1][2], "2026-10-21");
  assert.equal(rows[1][3], "08:59:30");
  assert.equal(rows[1][9], "On time");
  assert.equal(ctx._lock.releaseCalls, 1);
});

test("duplicate arrival is rejected and original time is kept", () => {
  const ctx = fresh();
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  const second = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(second.ok, false);
  assert.match(second.error, /already been recorded/i);
  assert.equal(ctx._sheets.Attendance.data.length, 2);
  assert.equal(ctx._sheets.Attendance.data[1][3], "08:59:30");
});

test("time values are understood in every shape a cell can return", () => {
  const ctx = fresh();
  assert.equal(ctx.minutesOfDay_("10:00"), 600);
  assert.equal(ctx.minutesOfDay_("10:00:00"), 600);
  assert.equal(ctx.minutesOfDay_(600), 600);
  assert.equal(ctx.minutesOfDay_(10 / 24), 600);
  assert.equal(ctx.minutesOfDay_("0.4166666666666667"), 600);
  assert.equal(ctx.minutesOfDay_(new Date("1899-12-30T04:38:50.000Z")), 600);
  assert.equal(ctx.minutesOfDay_("1899-12-30T04:38:50.000Z"), 600);
  assert.equal(ctx.minutesOfDay_(""), null);
  assert.equal(ctx.minutesOfDay_("nonsense"), null);
  assert.equal(ctx.minutesOfDay_("25:00"), null);
  assert.equal(ctx.minutesOfDay_(1441), null);
});

test("a missing LATE_AFTER row falls back to the default threshold", () => {
  const ctx = fresh({
    config: [
      ["Key", "Value"],
      ["COLLEGE_LAT", 32.7],
      ["COLLEGE_LNG", 75.3],
      ["RADIUS_M", 100],
      ["MAX_ACCURACY_M", 150]
    ],
    nowIso: "2026-10-21T10:30:00+05:30"
  });
  // No LATE_AFTER row: readConfig_ falls back to the seeded default 10:00.
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(ctx._sheets.Attendance.data[1][9], "Late");
});

test("late arrival is recorded as Late", () => {
  const ctx = fresh({ nowIso: "2026-10-21T10:30:00+05:30" });
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, true);
  assert.equal(ctx._sheets.Attendance.data[1][9], "Late");
});

test("arrival exactly at the threshold is On time", () => {
  const ctx = fresh({ nowIso: "2026-10-21T10:00:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(ctx._sheets.Attendance.data[1][9], "On time");
});

test("late detection works when the threshold is stored as a Date", () => {
  const ctx = fresh({ config: CONFIG_SHEET_DATE_THRESHOLD, nowIso: "2026-10-21T10:30:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(ctx._sheets.Attendance.data[1][9], "Late");

  const early = fresh({ config: CONFIG_SHEET_DATE_THRESHOLD, nowIso: "2026-10-21T09:30:00+05:30" });
  call(early, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(early._sheets.Attendance.data[1][9], "On time");
});

test("late detection works when the threshold is stored as an ISO string", () => {
  const ctx = fresh({ config: CONFIG_SHEET_ISO_THRESHOLD, nowIso: "2026-10-21T10:30:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(ctx._sheets.Attendance.data[1][9], "Late");
});

test("late detection works when the threshold is stored as a day fraction", () => {
  const ctx = fresh({ config: CONFIG_SHEET_SERIAL_THRESHOLD, nowIso: "2026-10-21T10:30:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(ctx._sheets.Attendance.data[1][9], "Late");
});

test("an unreadable threshold never marks a teacher late", () => {
  const ctx = fresh({
    config: [
      ["Key", "Value"],
      ["COLLEGE_LAT", 32.7],
      ["COLLEGE_LNG", 75.3],
      ["RADIUS_M", 100],
      ["LATE_AFTER", "not a time"],
      ["MAX_ACCURACY_M", 150]
    ],
    nowIso: "2026-10-21T10:30:00+05:30"
  });
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, true);
  assert.equal(ctx._sheets.Attendance.data[1][9], "On time");
});

test("departure updates the same row and computes hours worked", () => {
  const ctx = fresh({ nowIso: "2026-10-21T09:00:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });

  ctx._sheets.Attendance.data[1][3] = "09:00:00";
  const dep = call(ctx, { action: "mark", teacherId: "T001", type: "departure", lat: 32.7, lng: 75.3 });
  assert.equal(dep.ok, true);
  assert.equal(dep.time, "09:00:00");
  const row = ctx._sheets.Attendance.data[1];
  assert.equal(row[4], "09:00:00");
  assert.equal(row[7], 32.7);
  assert.equal(row[8], 75.3);
  assert.equal(row[10], 0);
  assert.equal(ctx._sheets.Attendance.data.length, 2);
});

test("hours worked spans multiple hours", () => {
  const ctx = fresh({ nowIso: "2026-10-21T14:30:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  ctx._sheets.Attendance.data[1][3] = "08:00:00";
  const dep = call(ctx, { action: "mark", teacherId: "T001", type: "departure", lat: 32.7, lng: 75.3 });
  assert.equal(dep.hoursWorked, 6.5);
});

test("departure without arrival is rejected", () => {
  const ctx = fresh();
  const res = call(ctx, { action: "mark", teacherId: "T003", type: "departure", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, false);
  assert.match(res.error, /check-in has not been recorded/i);
});

test("duplicate departure is rejected", () => {
  const ctx = fresh({ nowIso: "2026-10-21T14:30:00+05:30" });
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  call(ctx, { action: "mark", teacherId: "T001", type: "departure", lat: 32.7, lng: 75.3 });
  const again = call(ctx, { action: "mark", teacherId: "T001", type: "departure", lat: 32.7, lng: 75.3 });
  assert.equal(again.ok, false);
  assert.match(again.error, /already been recorded/i);
});

test("inactive teacher cannot mark attendance", () => {
  const ctx = fresh();
  const res = call(ctx, { action: "mark", teacherId: "T002", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, false);
  assert.match(res.error, /inactive/i);
});

test("invalid coordinates are rejected", () => {
  const ctx = fresh();
  assert.equal(call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: "x", lng: 75.3 }).ok, false);
  assert.equal(call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 999, lng: 75.3 }).ok, false);
  assert.equal(call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lng: 75.3 }).ok, false);
  assert.equal(call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7 }).ok, false);
});

test("today returns current status for the teacher", () => {
  const ctx = fresh();
  assert.equal(call(ctx, { action: "today", teacherId: "T001" }).marked, false);
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  const today = call(ctx, { action: "today", teacherId: "T001" });
  assert.equal(today.marked, true);
  assert.equal(today.arrivalTime, "08:59:30");
  assert.equal(today.departureTime, null);
  assert.equal(today.status, "On time");
});

test("lock is released even when the request fails", () => {
  const ctx = fresh();
  call(ctx, { action: "mark", teacherId: "NOPE", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(ctx._lock.waitCalls, 1);
  assert.equal(ctx._lock.releaseCalls, 1);
});

test("arrival is rejected before 8:00 AM and from 3:00 PM onwards", () => {
  const early = fresh({ nowIso: "2026-10-21T07:59:00+05:30" });
  const earlyRes = call(early, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(earlyRes.ok, false);
  assert.match(earlyRes.error, /8:00 AM and 3:00 PM/i);

  const late = fresh({ nowIso: "2026-10-21T15:00:00+05:30" });
  const lateRes = call(late, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(lateRes.ok, false);
  assert.match(lateRes.error, /8:00 AM and 3:00 PM/i);

  const edge = fresh({ nowIso: "2026-10-21T08:00:00+05:30" });
  assert.equal(call(edge, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 }).ok, true);
});

test("leave is allowed inside working hours and does not require location", () => {
  const ctx = fresh({ nowIso: "2026-10-21T09:00:00+05:30" });
  const res = call(ctx, { action: "leave", teacherId: "T001" });
  assert.equal(res.ok, true);
  assert.equal(res.type, "leave");
  assert.equal(res.time, "09:00:00");
  const row = ctx._sheets.Leaves.data[1];
  assert.equal(row[0], "T001");
  assert.equal(row[1], "Dr Asha Sharma");
  assert.equal(row[2], "2026-10-21");
  assert.equal(row[3], "09:00:00");
  assert.equal(row[4], "2026-10-21 09:00:00");
});

test("leave is rejected outside working hours", () => {
  const evening = fresh({ nowIso: "2026-10-21T18:30:00+05:30" });
  const res = call(evening, { action: "leave", teacherId: "T001" });
  assert.equal(res.ok, false);
  assert.match(res.error, /8:00 AM and 3:00 PM/i);
  assert.equal(evening._sheets.Leaves.data.length, 1, "no leave row may be written");

  const early = fresh({ nowIso: "2026-10-21T07:30:00+05:30" });
  const earlyRes = call(early, { action: "leave", teacherId: "T001" });
  assert.equal(earlyRes.ok, false);
  assert.match(earlyRes.error, /8:00 AM and 3:00 PM/i);

  const edge = fresh({ nowIso: "2026-10-21T14:59:00+05:30" });
  assert.equal(call(edge, { action: "leave", teacherId: "T001" }).ok, true);

  const closing = fresh({ nowIso: "2026-10-21T15:00:00+05:30" });
  assert.equal(call(closing, { action: "leave", teacherId: "T001" }).ok, false);
});

test("a leave that already exists is reported before the working hours check", () => {
  const ctx = fresh({
    nowIso: "2026-10-21T16:00:00+05:30",
    leaves: [
      ["Teacher ID", "Teacher Name", "Date", "Leave Time", "Marked At"],
      ["T001", "Dr Asha Sharma", "2026-10-21", "09:00:00", "2026-10-21 09:00:00"]
    ]
  });
  const res = call(ctx, { action: "leave", teacherId: "T001" });
  assert.equal(res.ok, false);
  assert.match(res.error, /already been recorded/i);
});

test("duplicate leave on the same day is rejected", () => {
  const ctx = fresh();
  assert.equal(call(ctx, { action: "leave", teacherId: "T001" }).ok, true);
  const second = call(ctx, { action: "leave", teacherId: "T001" });
  assert.equal(second.ok, false);
  assert.match(second.error, /already been recorded/i);
  assert.equal(ctx._sheets.Leaves.data.length, 2);
});

test("leave is rejected when attendance already exists", () => {
  const ctx = fresh();
  call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  const res = call(ctx, { action: "leave", teacherId: "T001" });
  assert.equal(res.ok, false);
  assert.match(res.error, /cannot be recorded after check-in or check-out/i);
});

test("attendance is rejected when leave was already recorded", () => {
  const ctx = fresh();
  call(ctx, { action: "leave", teacherId: "T001" });
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, false);
  assert.match(res.error, /leave has already been recorded/i);
});

test("inactive teacher cannot record leave", () => {
  const ctx = fresh();
  const res = call(ctx, { action: "leave", teacherId: "T002" });
  assert.equal(res.ok, false);
  assert.match(res.error, /inactive/i);
});

test("today reports server time and attendance window", () => {
  const open = fresh({ nowIso: "2026-10-21T09:00:00+05:30" });
  const openRes = call(open, { action: "today", teacherId: "T001" });
  assert.equal(openRes.attendanceOpen, true);
  assert.equal(openRes.serverTime, "09:00:00");
  assert.equal(openRes.date, "2026-10-21");
  assert.equal(openRes.arrivalTime, null);
  assert.equal(openRes.departureTime, null);

  const closed = fresh({ nowIso: "2026-10-21T16:00:00+05:30" });
  assert.equal(call(closed, { action: "today", teacherId: "T001" }).attendanceOpen, false);
});

test("today reports leave state and blocks further attendance", () => {
  const ctx = fresh();
  call(ctx, { action: "leave", teacherId: "T001" });
  const res = call(ctx, { action: "today", teacherId: "T001" });
  assert.equal(res.leave, true);
  assert.equal(res.marked, false);
});

test("today matches an existing row whose date cell is a Date object", () => {
  const ctx = fresh({
    attendance: [
      ATTENDANCE_HEADER.slice(),
      ["T001", "Dr Asha Sharma", new Date("2026-10-21T00:00:00+05:30"), "09:10:00", "", 32.7, 75.3, "", "", "On time", ""]
    ]
  });
  const res = call(ctx, { action: "today", teacherId: "T001" });
  assert.equal(res.marked, true);
  assert.equal(res.arrivalTime, "09:10:00");
  assert.equal(res.departureTime, null);
});

test("departure can be marked when the existing row date cell is a Date object", () => {
  const ctx = fresh({
    nowIso: "2026-10-21T10:00:00+05:30",
    attendance: [
      ATTENDANCE_HEADER.slice(),
      ["T001", "Dr Asha Sharma", new Date("2026-10-21T00:00:00+05:30"), "09:10:00", "", 32.7, 75.3, "", "", "On time", ""]
    ]
  });
  const dep = call(ctx, { action: "mark", teacherId: "T001", type: "departure", lat: 32.7, lng: 75.3 });
  assert.equal(dep.ok, true);
  assert.equal(ctx._sheets.Attendance.data[1][4], "10:00:00");
});

test("report action is not supported", () => {
  const ctx = fresh();
  const res = call(ctx, { action: "report", month: 10, year: 2026 });
  assert.equal(res.ok, false);
  assert.match(res.error, /unknown action/i);
});

test("doGet reports service health", () => {
  const ctx = fresh();
  const out = ctx.doGet();
  assert.equal(JSON.parse(out.getContent()).ok, true);
});

// ---- Face enrollment and face gate -----------------------------------------

function vec(value) {
  return Array.from({ length: 128 }, () => value);
}

const CONFIG_FACE_ON = [
  ["Key", "Value"],
  ["COLLEGE_LAT", 32.7],
  ["COLLEGE_LNG", 75.3],
  ["RADIUS_M", 100],
  ["LATE_AFTER", "10:00"],
  ["MAX_ACCURACY_M", 150],
  ["REQUIRE_FACE", "yes"],
  ["FACE_MATCH_THRESHOLD", 0.6]
];

// The no-write face test is disabled unless explicitly enabled. This mirrors a
// separate test deployment; the production endpoint keeps the default "no".
const CONFIG_FACE_TEST_ON = CONFIG_FACE_ON.concat([["ENABLE_FACE_TEST", "yes"]]);

const CONFIG_WIFI_ON = [
  ["Key", "Value"],
  ["COLLEGE_LAT", 32.7],
  ["COLLEGE_LNG", 75.3],
  ["RADIUS_M", 100],
  ["LATE_AFTER", "10:00"],
  ["MAX_ACCURACY_M", 150],
  ["REQUIRE_WIFI", "yes"]
];

test("config reports face and wifi flags (off by default)", () => {
  const res = call(fresh(), { action: "config" });
  assert.equal(res.ok, true);
  assert.equal(res.requireFace, false);
  assert.equal(res.requireWifi, false);
});

test("enrollment stores a template and consumes the one-time token", () => {
  const ctx = fresh();
  const token = ctx.createEnrollmentToken("T001");
  assert.ok(token && token.length >= 6, "a token must be generated");
  const res = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
  assert.equal(res.templateSaved, true);
  assert.equal(res.tokenRetired, true);
  assert.equal(res.tokenRetirement, "removed");
  const faces = ctx._sheets.Faces.data;
  assert.equal(faces.length, 2);
  assert.equal(faces[1][0], "T001");
  assert.ok(faces[1][1], "template must be stored");

  const again = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(again.ok, false, "a token must not be reusable");
});

test("enrollment requires consent and a valid token", () => {
  const ctx = fresh();
  const noConsent = call(ctx, {
    action: "enrollFace", teacherId: "T001", token: "X", consent: false, descriptor: vec(0.1)
  });
  assert.equal(noConsent.ok, false);
  assert.match(noConsent.error, /consent/i);

  const badToken = call(ctx, {
    action: "enrollFace", teacherId: "T001", token: "NOPE", consent: true, descriptor: vec(0.1)
  });
  assert.equal(badToken.ok, false);
  assert.match(badToken.error, /invalid, expired or already used/i);
});

test("face gate rejects a mark when no template is enrolled", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /not registered/i);
});

test("face gate blocks a mark without a descriptor", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, false);
  assert.match(res.error, /face verification is required/i);
});

test("face gate rejects a mismatched descriptor", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(1.1)
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /face verification failed/i);
});

test("face gate allows a matching descriptor and records On time", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
  assert.equal(ctx._sheets.Attendance.data[1][9], "On time");
});

// Both face and Wi-Fi enforced together, to prove all three checks must pass.
const CONFIG_ALL_ON = CONFIG_WIFI_ON.concat([
  ["REQUIRE_FACE", "yes"],
  ["FACE_MATCH_THRESHOLD", 0.6]
]);

// --- Wi-Fi gateway gate (genuine server-side verification) ---

test("wifi gate rejects a mark with no proof token (direct endpoint bypass)", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const before = ctx._sheets.Attendance.data.length;
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_TOKEN_REQUIRED");
  assert.equal(ctx._sheets.Attendance.data.length, before, "no attendance may be written without Wi-Fi proof");
});

test("wifi gate rejects a forged token signature", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const good = mintWifiToken("test-wifi-secret", validWifiClaims(ctx, "T001"));
  const forged = good.slice(0, good.length - 4) + "AAAA";
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: forged });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_TOKEN_INVALID");
});

test("wifi gate rejects a token signed with a different secret", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const claims = validWifiClaims(ctx, "T001");
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: mintWifiToken("attacker-secret", claims) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_TOKEN_INVALID");
});

test("wifi gate rejects a token minted for another teacher", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const claims = validWifiClaims(ctx, "T003");
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: mintWifiToken("test-wifi-secret", claims) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_TOKEN_WRONG_TEACHER");
});

test("wifi gate rejects an expired token", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const claims = validWifiClaims(ctx, "T001");
  claims.iat = nowSec(ctx) - 600;
  claims.exp = nowSec(ctx) - 300;
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: mintWifiToken("test-wifi-secret", claims) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_TOKEN_EXPIRED");
});

test("wifi gate rejects a token whose lifetime exceeds the configured maximum", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const claims = validWifiClaims(ctx, "T001");
  claims.exp = claims.iat + 3600;
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: mintWifiToken("test-wifi-secret", claims) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_TOKEN_INVALID");
});

test("wifi gate accepts a valid token and records attendance", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const token = mintWifiToken("test-wifi-secret", validWifiClaims(ctx, "T001"));
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: token });
  assert.equal(res.ok, true);
  assert.equal(ctx._sheets.Attendance.data.length, 2);
  assert.equal(ctx._sheets.Attendance.data[1][9], "On time");
});

test("wifi token is single-use (replay is rejected)", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON });
  const token = mintWifiToken("test-wifi-secret", validWifiClaims(ctx, "T001"));
  const first = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: token });
  assert.equal(first.ok, true);
  const second = call(ctx, { action: "mark", teacherId: "T001", type: "departure", lat: 32.7, lng: 75.3, wifiToken: token });
  assert.equal(second.ok, false);
  assert.equal(second.code, "WIFI_TOKEN_REPLAYED");
});

test("wifi gate fails closed when the server secret is missing", () => {
  const ctx = fresh({ config: CONFIG_WIFI_ON, scriptProps: { WIFI_TOKEN_SECRET: "" } });
  const claims = validWifiClaims(ctx, "T001");
  const res = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: mintWifiToken("", claims) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "WIFI_NOT_CONFIGURED");
});

test("wifi check is skipped while REQUIRE_WIFI is off", () => {
  const res = call(fresh(), { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, true);
});

test("all three checks are required: GPS, face and Wi-Fi must all pass", () => {
  const ctx = fresh({ config: CONFIG_ALL_ON });
  const enroll = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token: enroll, consent: true, descriptor: vec(0.1) });
  const token = mintWifiToken("test-wifi-secret", validWifiClaims(ctx, "T001"));
  const ok = call(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1), wifiToken: token });
  assert.equal(ok.ok, true, "all three checks pass");

  const noWifiCtx = fresh({ config: CONFIG_ALL_ON });
  const t2 = noWifiCtx.createEnrollmentToken("T001");
  call(noWifiCtx, { action: "enrollFace", teacherId: "T001", token: t2, consent: true, descriptor: vec(0.1) });
  const noWifi = call(noWifiCtx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1) });
  assert.equal(noWifi.ok, false);
  assert.equal(noWifi.code, "WIFI_TOKEN_REQUIRED");

  const noFaceCtx = fresh({ config: CONFIG_ALL_ON });
  const faceToken = mintWifiToken("test-wifi-secret", validWifiClaims(noFaceCtx, "T001"));
  const noFace = call(noFaceCtx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, wifiToken: faceToken });
  assert.equal(noFace.ok, false);
  assert.match(noFace.error, /not registered/i);

  const badGpsCtx = fresh({ config: CONFIG_ALL_ON });
  const g = badGpsCtx.createEnrollmentToken("T001");
  call(badGpsCtx, { action: "enrollFace", teacherId: "T001", token: g, consent: true, descriptor: vec(0.1) });
  const gpsToken = mintWifiToken("test-wifi-secret", validWifiClaims(badGpsCtx, "T001"));
  const badGps = call(badGpsCtx, { action: "mark", teacherId: "T001", type: "arrival", lat: 31.0, lng: 74.0, accuracy: 20, descriptor: vec(0.1), wifiToken: gpsToken });
  assert.equal(badGps.ok, false);
});

test("face coverage reports active teachers lacking a usable template", () => {
  const ctx = fresh();
  const cov = ctx.getFaceEnrollmentCoverage();
  assert.equal(cov.total, 2, "only active teachers are counted; T002 is inactive");
  assert.deepEqual([...cov.missing].sort(), ["T001", "T003"]);
  assert.equal(cov.ok, false);

  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const after = ctx.getFaceEnrollmentCoverage();
  assert.deepEqual([...after.missing], ["T003"]);
  assert.equal(after.enrolled, 1);
  assert.equal(after.ok, false);
});

test("global face enforcement is not satisfied by only one enrolled teacher", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  assert.equal(ctx.getFaceEnrollmentCoverage().ok, false, "T003 is active but not enrolled");
  const res = call(ctx, { action: "mark", teacherId: "T003", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1) });
  assert.equal(res.ok, false);
  assert.match(res.error, /not registered/i);
});

test("automatic leave never requires face or Wi-Fi proof", () => {
  const ctx = fresh({ nowIso: "2026-10-21T16:00:00+05:30", config: CONFIG_ALL_ON });
  ctx.autoMarkAbsentAsLeave();
  const ids = ctx._sheets.Leaves.data.slice(1).map((r) => r[0]).sort();
  assert.deepEqual(ids, ["T001", "T003"]);
});


test("testFaceMatch is disabled by default so the live endpoint is not a matching oracle", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const beforeA = ctx._sheets.Attendance.data.length;
  const beforeL = ctx._sheets.Leaves.data.length;
  const res = call(ctx, { action: "testFaceMatch", teacherId: "T001", descriptor: vec(0.1) });
  assert.equal(res.ok, false);
  assert.match(res.error, /not enabled/i);
  assert.equal(res.match, undefined, "no match result is revealed while disabled");
  assert.equal(res.distance, undefined, "no distance is revealed while disabled");

  const unknown = call(ctx, { action: "testFaceMatch", teacherId: "NOPE", descriptor: vec(0.1) });
  assert.match(unknown.error, /not enabled/i, "disabled endpoint must not reveal whether a Teacher ID exists");

  assert.equal(ctx._sheets.Attendance.data.length, beforeA);
  assert.equal(ctx._sheets.Leaves.data.length, beforeL);
});

test("testFaceMatch returns MATCH for registered face and writes nothing", () => {
  const ctx = fresh({ config: CONFIG_FACE_TEST_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const beforeA = ctx._sheets.Attendance.data.length;
  const beforeL = ctx._sheets.Leaves.data.length;
  const res = call(ctx, { action: "testFaceMatch", teacherId: "T001", descriptor: vec(0.1) });
  assert.equal(res.ok, true);
  assert.equal(res.action, "testFaceMatch");
  assert.equal(res.result, "MATCH");
  assert.equal(res.match, true);
  assert.equal(res.attendanceWritten, false);
  assert.equal(typeof res.distance, "number");
  assert.equal(res.distance <= res.threshold, true);
  assert.equal(ctx._sheets.Attendance.data.length, beforeA);
  assert.equal(ctx._sheets.Leaves.data.length, beforeL);
});

test("testFaceMatch returns NO MATCH for different face and writes nothing", () => {
  const ctx = fresh({ config: CONFIG_FACE_TEST_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const beforeA = ctx._sheets.Attendance.data.length;
  const beforeL = ctx._sheets.Leaves.data.length;
  const res = call(ctx, { action: "testFaceMatch", teacherId: "T001", descriptor: vec(1.1) });
  assert.equal(res.ok, true);
  assert.equal(res.result, "NO_MATCH");
  assert.equal(res.match, false);
  assert.equal(res.code, "FACE_MISMATCH");
  assert.equal(res.attendanceWritten, false);
  assert.equal(typeof res.distance, "number");
  assert.equal(ctx._sheets.Attendance.data.length, beforeA);
  assert.equal(ctx._sheets.Leaves.data.length, beforeL);
});

test("testFaceMatch enforces consent/template validation and writes nothing", () => {
  const ctx = fresh({ config: CONFIG_FACE_TEST_ON });
  ctx._sheets.Faces = new MockSheet("Faces", [
    FACES_HEADER,
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", ""]
  ]);
  const beforeA = ctx._sheets.Attendance.data.length;
  const beforeL = ctx._sheets.Leaves.data.length;
  const res = call(ctx, { action: "testFaceMatch", teacherId: "T001", descriptor: vec(0.1) });
  assert.equal(res.ok, false);
  assert.equal(res.code, "FACE_CONSENT_REQUIRED");
  assert.equal(res.attendanceWritten, false);
  assert.equal(ctx._sheets.Attendance.data.length, beforeA);
  assert.equal(ctx._sheets.Leaves.data.length, beforeL);
});

// ---- Backend GPS evidence ---------------------------------------------------

test("GPS outside the college radius is rejected by the backend", () => {
  const ctx = fresh();
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.72, lng: 75.32, accuracy: 25
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /outside the college campus/i);
  assert.equal(ctx._sheets.Attendance.data.length, 1, "no row may be written");
});

test("GPS inside the college radius is accepted", () => {
  const ctx = fresh();
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7003, lng: 75.3003, accuracy: 25
  });
  assert.equal(res.ok, true);
});

test("missing GPS accuracy is rejected", () => {
  const ctx = fresh();
  const res = post(ctx, { action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3 });
  assert.equal(res.ok, false);
  assert.match(res.error, /accuracy/i);
});

test("invalid GPS accuracy is rejected", () => {
  const ctx = fresh();
  const bad = post(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, accuracy: "not-a-number"
  });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /invalid/i);

  const negative = post(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, accuracy: -5
  });
  assert.equal(negative.ok, false);
  assert.match(negative.error, /invalid/i);
});

test("GPS accuracy weaker than the configured maximum is rejected", () => {
  const ctx = fresh();
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, accuracy: 500
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /too weak/i);
});

test("GPS accuracy exactly at the configured maximum is accepted", () => {
  const ctx = fresh();
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, accuracy: 150
  });
  assert.equal(res.ok, true);
});

// ---- Strict face descriptor and template-version validation ----------------

test("descriptor must be exactly 128 finite values in range", () => {
  const ctx = fresh();
  const token = ctx.createEnrollmentToken("T001");

  const notArray = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: "nope" });
  assert.equal(notArray.ok, false);

  const short = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1).slice(0, 127) });
  assert.equal(short.ok, false);

  const long = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1).concat([0.1]) });
  assert.equal(long.ok, false);

  const nonFinite = vec(0.1);
  nonFinite[5] = "abc";
  const badValue = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: nonFinite });
  assert.equal(badValue.ok, false);

  const numericString = vec(0.1);
  numericString[3] = "0.1";
  const coercible = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: numericString });
  assert.equal(coercible.ok, false, "descriptor values must be real numbers, not numeric strings");

  const outOfRange = vec(0.1);
  outOfRange[0] = 1e9;
  const tooBig = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: outOfRange });
  assert.equal(tooBig.ok, false);

  // None of the invalid attempts may consume the one-time token.
  const good = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  assert.equal(good.ok, true);
});

test("unsupported enrollment template version is rejected", () => {
  const ctx = fresh();
  const token = ctx.createEnrollmentToken("T001");
  const res = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true,
    descriptor: vec(0.1), templateVersion: "2"
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /unsupported/i);

  const good = call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  assert.equal(good.ok, true, "an unsupported version must not consume the token");
});

test("an unsupported stored template version blocks attendance", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  ctx._sheets.Faces = new MockSheet("Faces", [
    ["Teacher ID", "Face Template", "Face Registered At", "Template Version", "Consent At"],
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "9", "2026-10-20 10:00:00"]
  ]);
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /version/i);
});

test("an invalid stored template blocks attendance", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  ctx._sheets.Faces = new MockSheet("Faces", [
    ["Teacher ID", "Face Template", "Face Registered At", "Template Version", "Consent At"],
    ["T001", JSON.stringify([1, 2, 3]), "2026-10-20 10:00:00", "1", "2026-10-20 10:00:00"]
  ]);
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /template/i);
});

test("expired enrollment token is rejected", () => {
  const ctx = fresh();
  const token = ctx.createEnrollmentToken("T001");
  ctx._advance(16 * 60 * 1000);
  const res = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /invalid, expired or already used/i);
  assert.equal(ctx._sheets.Faces, undefined, "nothing may be stored");
});

function faceConfig(threshold) {
  return [
    ["Key", "Value"],
    ["COLLEGE_LAT", 32.7],
    ["COLLEGE_LNG", 75.3],
    ["RADIUS_M", 100],
    ["LATE_AFTER", "10:00"],
    ["MAX_ACCURACY_M", 150],
    ["REQUIRE_FACE", "yes"],
    ["FACE_MATCH_THRESHOLD", threshold]
  ];
}

const FACES_HEADER = ["Teacher ID", "Face Template", "Face Registered At", "Template Version", "Consent At"];

test("a stored template without valid consent blocks attendance", () => {
  for (const consent of ["", "withdrawn", "no", false]) {
    const ctx = fresh({ config: CONFIG_FACE_ON });
    ctx._sheets.Faces = new MockSheet("Faces", [
      FACES_HEADER,
      ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", consent]
    ]);
    const res = call(ctx, {
      action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "FACE_CONSENT_REQUIRED");
    assert.match(res.error, /consent/i);
    assert.equal(ctx._sheets.Attendance.data.length, 1, "no row may be written");
  }
});

test("duplicate face rows block attendance", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  ctx._sheets.Faces = new MockSheet("Faces", [
    FACES_HEADER,
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", "2026-10-20 10:00:00"],
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:05:00", "1", "2026-10-20 10:05:00"]
  ]);
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "FACE_TEMPLATE_DUPLICATE");
  assert.match(res.error, /multiple face records|duplicate/i);
  assert.equal(ctx._sheets.Attendance.data.length, 1, "no row may be written");
});

test("duplicate face rows block enrollment without consuming the token", () => {
  const ctx = fresh();
  ctx._sheets.Faces = new MockSheet("Faces", [
    FACES_HEADER,
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", "2026-10-20 10:00:00"],
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:05:00", "1", "2026-10-20 10:05:00"]
  ]);
  const token = ctx.createEnrollmentToken("T001");
  const blocked = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.2)
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "FACE_TEMPLATE_DUPLICATE");

  ctx._sheets.Faces = new MockSheet("Faces", [
    FACES_HEADER,
    ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", "2026-10-20 10:00:00"]
  ]);
  const retry = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.2)
  });
  assert.equal(retry.ok, true, "a duplicate error must not consume the token");
});

test("a failed template save does not consume the enrollment token", () => {
  const ctx = fresh();
  ctx._sheets.Faces = new MockSheet("Faces", [FACES_HEADER]);
  const token = ctx.createEnrollmentToken("T001");
  ctx._sheets.Faces.failNextWrite = true;
  const failed = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "FACE_SAVE_FAILED");
  assert.equal(failed.templateSaved, false);
  assert.equal(failed.tokenRetired, false);
  assert.equal(failed.tokenRetirement, "not_attempted");
  assert.match(failed.error, /still valid|try again/i);

  const retry = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(retry.ok, true, "the same token must work after a failed save");
  assert.equal(retry.templateSaved, true);
  assert.equal(retry.tokenRetired, true);
  assert.equal(ctx._sheets.Faces.data.length, 2);
});

test("strict consent accepts only recognised values", () => {
  const accepted = [
    true, "yes", "TRUE", "1", "on", "accepted", "granted", "consented",
    "2026-10-20 10:00:00", "2026-10-20T10:00:00.000Z",
    new Date("2026-10-20T10:00:00.000Z"), 1
  ];
  for (const consent of accepted) {
    const ctx = fresh({ config: CONFIG_FACE_ON });
    ctx._sheets.Faces = new MockSheet("Faces", [
      FACES_HEADER,
      ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", consent]
    ]);
    const res = call(ctx, {
      action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
    });
    assert.equal(res.ok, true, "consent value must be accepted: " + String(consent));
    assert.equal(ctx._sheets.Attendance.data.length, 2);
  }
});

test("strict consent rejects unknown, pending and negative values", () => {
  const rejected = [
    null, undefined, "", "   ", "pending", "n/a", "N/A", "withdrawn", "revoked",
    "declined", "false", "no", "0", false, 0, "maybe", "unknown", "2026-13-01",
    "2026-02-31"
  ];
  for (const consent of rejected) {
    const ctx = fresh({ config: CONFIG_FACE_ON });
    ctx._sheets.Faces = new MockSheet("Faces", [
      FACES_HEADER,
      ["T001", JSON.stringify(vec(0.1)), "2026-10-20 10:00:00", "1", consent]
    ]);
    const res = call(ctx, {
      action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
    });
    assert.equal(res.ok, false, "consent value must be rejected: " + String(consent));
    assert.equal(res.code, "FACE_CONSENT_REQUIRED");
    assert.equal(ctx._sheets.Attendance.data.length, 1, "no row may be written");
  }
});

test("a failed token removal invalidates the token with a marker", () => {
  const ctx = fresh();
  const token = ctx.createEnrollmentToken("T001");
  ctx._cacheFail.remove = true;
  const res = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
  assert.equal(res.templateSaved, true);
  assert.equal(res.tokenRetired, true);
  assert.equal(res.tokenRetirement, "invalidated");
  assert.equal(res.warning, undefined);

  const reuse = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(reuse.ok, false);
  assert.match(reuse.error, /invalid, expired or already used/i);
  assert.equal(ctx._sheets.Faces.data.length, 2, "no duplicate may be created");
});

test("a failed token removal and marker is reported, and retry preserves the template", () => {
  const ctx = fresh();
  const token = ctx.createEnrollmentToken("T001");
  ctx._cacheFail.remove = true;
  ctx._cacheFail.put = true;
  const first = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(first.ok, true);
  assert.equal(first.templateSaved, true);
  assert.equal(first.tokenRetired, false);
  assert.equal(first.tokenRetirement, "failed");
  assert.match(first.warning, /could not be retired/i);
  const stored = ctx._sheets.Faces.data[1][1];

  const retry = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.2)
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.alreadySaved, true);
  assert.equal(retry.tokenRetired, true);
  assert.equal(ctx._sheets.Faces.data[1][1], stored, "the existing template must not be overwritten");
  assert.equal(ctx._sheets.Faces.data.length, 2);
});

test("a write that applies and then throws is reconciled without a duplicate", () => {
  const ctx = fresh();
  ctx._sheets.Faces = new MockSheet("Faces", [FACES_HEADER]);
  const token = ctx.createEnrollmentToken("T001");
  ctx._sheets.Faces.partialWriteNext = "full";
  const res = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
  assert.equal(res.templateSaved, true);
  assert.equal(res.recovered, true);
  assert.equal(res.tokenRetired, true);
  assert.equal(ctx._sheets.Faces.data.length, 2);

  const reuse = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(reuse.ok, false, "the token must be retired after reconciliation");
});

test("a truncated write is repaired on retry without duplicating a row", () => {
  const ctx = fresh();
  ctx._sheets.Faces = new MockSheet("Faces", [FACES_HEADER]);
  const token = ctx.createEnrollmentToken("T001");
  ctx._sheets.Faces.partialWriteNext = "truncated";
  const failed = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "FACE_SAVE_FAILED");
  assert.equal(ctx._sheets.Faces.data.length, 2, "the partial row exists");

  const retry = call(ctx, {
    action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.templateSaved, true);
  assert.equal(retry.tokenRetired, true);
  assert.equal(ctx._sheets.Faces.data.length, 2, "retry must update, not duplicate");
  assert.equal(JSON.parse(ctx._sheets.Faces.data[1][1]).length, 128);
});

test("a malformed mark descriptor is reported as invalid, not missing", () => {
  const ctx = fresh({ config: CONFIG_FACE_ON });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3,
    descriptor: vec(0.1).slice(0, 127)
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "INVALID_DESCRIPTOR");
  assert.match(res.error, /face data received was invalid/i);
});

test("an unsafe face threshold blocks attendance", () => {
  for (const threshold of [0.9, 0.1, "abc"]) {
    const ctx = fresh({ config: faceConfig(threshold) });
    const token = ctx.createEnrollmentToken("T001");
    call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
    const res = call(ctx, {
      action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
    });
    assert.equal(res.ok, false, "threshold " + String(threshold) + " must be rejected");
    assert.equal(res.code, "FACE_CONFIG_INVALID");
    assert.match(res.error, /configured correctly/i);
    assert.equal(ctx._sheets.Attendance.data.length, 1, "no row may be written");
  }
});

test("the minimum safe face threshold is accepted", () => {
  const ctx = fresh({ config: faceConfig(0.35) });
  const token = ctx.createEnrollmentToken("T001");
  call(ctx, { action: "enrollFace", teacherId: "T001", token, consent: true, descriptor: vec(0.1) });
  const res = call(ctx, {
    action: "mark", teacherId: "T001", type: "arrival", lat: 32.7, lng: 75.3, descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
});

test("config endpoint reports threshold validity", () => {
  const good = call(fresh({ config: CONFIG_FACE_ON }), { action: "config" });
  assert.equal(good.faceMatchThreshold, 0.6);
  assert.equal(good.faceConfigValid, true);

  const bad = call(fresh({ config: faceConfig(0.9) }), { action: "config" });
  assert.equal(bad.faceMatchThreshold, null);
  assert.equal(bad.faceConfigValid, false);
});

// ---- Admin-created enrollment tokens ---------------------------------------

const CONFIG_ADMIN_ON = CONFIG_SHEET.concat([["ADMIN_TEACHER_IDS", "T001"]]);

function seedAdminFace(ctx, teacherId = "T001", value = 0.1, consent = "2026-10-20 10:00:00") {
  ctx._sheets.Faces = new MockSheet("Faces", [
    FACES_HEADER,
    [teacherId, JSON.stringify(vec(value)), "2026-10-20 10:00:00", "1", consent]
  ]);
}

test("admin face creates a token bound to the target teacher", () => {
  const ctx = fresh({ config: CONFIG_ADMIN_ON });
  seedAdminFace(ctx);
  const res = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T003",
    descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
  assert.equal(res.adminTeacherId, "T001");
  assert.equal(res.teacherId, "T003");
  assert.ok(res.token);
  assert.equal(res.expiresInSeconds, 900);

  const wrongTeacher = call(ctx, {
    action: "enrollFace", teacherId: "T001", token: res.token, consent: true, descriptor: vec(0.1)
  });
  assert.equal(wrongTeacher.ok, false, "token must stay bound to the target teacher");

  const enrolled = call(ctx, {
    action: "enrollFace", teacherId: "T003", token: res.token, consent: true, descriptor: vec(0.2)
  });
  assert.equal(enrolled.ok, true);
  assert.equal(ctx._sheets.Faces.data.some((r) => r[0] === "T003"), true);
});

test("admin token creation rejects a teacher who is not an admin", () => {
  const ctx = fresh({ config: CONFIG_ADMIN_ON });
  seedAdminFace(ctx);
  const res = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T003",
    targetTeacherId: "T001",
    descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "ADMIN_AUTH_FAILED");
  assert.match(res.error, /admin verification failed/i);
});

test("admin token creation requires a matching admin face", () => {
  const ctx = fresh({ config: CONFIG_ADMIN_ON });
  seedAdminFace(ctx);
  const res = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T003",
    descriptor: vec(1.1)
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "ADMIN_AUTH_FAILED");
});

test("admin token creation requires an enrolled, consented admin face", () => {
  const noFace = fresh({ config: CONFIG_ADMIN_ON });
  const missing = call(noFace, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T003",
    descriptor: vec(0.1)
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "ADMIN_AUTH_FAILED");

  const noConsent = fresh({ config: CONFIG_ADMIN_ON });
  seedAdminFace(noConsent, "T001", 0.1, "withdrawn");
  const withdrawn = call(noConsent, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T003",
    descriptor: vec(0.1)
  });
  assert.equal(withdrawn.ok, false);
  assert.equal(withdrawn.code, "ADMIN_AUTH_FAILED");
});

test("admin token creation is disabled until ADMIN_TEACHER_IDS is configured", () => {
  const ctx = fresh();
  seedAdminFace(ctx);
  const res = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T003",
    descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "ADMIN_ENROLL_NOT_CONFIGURED");
  assert.match(res.error, /ADMIN_TEACHER_IDS/i);
});

test("admin token creation accepts a comma separated admin list", () => {
  const ctx = fresh({ config: CONFIG_SHEET.concat([["ADMIN_TEACHER_IDS", "T001, T003"]]) });
  seedAdminFace(ctx, "T003", 0.1);
  const res = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T003",
    targetTeacherId: "T001",
    descriptor: vec(0.1)
  });
  assert.equal(res.ok, true);
  assert.equal(res.teacherId, "T001");
});

test("admin token creation resolves the target only after admin verification", () => {
  const ctx = fresh({ config: CONFIG_ADMIN_ON });
  seedAdminFace(ctx);
  const res = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T003",
    targetTeacherId: "T999",
    descriptor: vec(0.1)
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "ADMIN_AUTH_FAILED", "an unknown target must not be revealed to a non-admin");

  const inactive = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T002",
    descriptor: vec(0.1)
  });
  assert.equal(inactive.ok, false);
  assert.equal(inactive.code, "TEACHER_INACTIVE");

  const unknown = call(ctx, {
    action: "createEnrollToken",
    adminTeacherId: "T001",
    targetTeacherId: "T999",
    descriptor: vec(0.1)
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "TEACHER_NOT_FOUND");
});

// ---- Automatic leave trigger -----------------------------------------------

test("createAutoLeaveTrigger is idempotent and targets the right handler", () => {
  const ctx = fresh();
  ctx.createAutoLeaveTrigger();
  ctx.createAutoLeaveTrigger();
  assert.equal(ctx._triggers.length, 1);
  assert.equal(ctx._triggers[0].getHandlerFunction(), "autoMarkAbsentAsLeave");
});

test("automatic leave runs after 3 PM only for absent active teachers", () => {
  const ctx = fresh({ nowIso: "2026-10-21T16:00:00+05:30" });
  ctx.autoMarkAbsentAsLeave();
  const ids = ctx._sheets.Leaves.data.slice(1).map((r) => r[0]).sort();
  assert.deepEqual(ids, ["T001", "T003"], "active absent teachers only; T002 is inactive");
});

test("automatic leave does not run during college hours", () => {
  const ctx = fresh({ nowIso: "2026-10-21T14:00:00+05:30" });
  ctx.autoMarkAbsentAsLeave();
  assert.equal(ctx._sheets.Leaves.data.length, 1);
});

test("automatic leave skips checked-in teachers and existing leave, without overwriting data", () => {
  const ctx = fresh({
    nowIso: "2026-10-21T16:00:00+05:30",
    attendance: [
      ATTENDANCE_HEADER.slice(),
      ["T001", "Dr Asha Sharma", "2026-10-21", "09:00:00", "", 32.7, 75.3, "", "", "On time", ""]
    ],
    leaves: [
      ["Teacher ID", "Teacher Name", "Date", "Leave Time", "Marked At"],
      ["T003", "Ms Chitra Devi", "2026-10-21", "09:00:00", "2026-10-21 09:00:00"]
    ]
  });
  const attendanceBefore = ctx._sheets.Attendance.data[1].slice();
  ctx.autoMarkAbsentAsLeave();
  const ids = ctx._sheets.Leaves.data.slice(1).map((r) => r[0]);
  assert.equal(ids.includes("T001"), false, "a checked-in teacher must not get leave");
  assert.equal(ids.filter((id) => id === "T003").length, 1, "existing leave must not be duplicated");
  assert.deepEqual(ctx._sheets.Attendance.data[1], attendanceBefore);
});

test("automatic leave marks a blank attendance row as Leave", () => {
  const ctx = fresh({
    nowIso: "2026-10-21T16:00:00+05:30",
    attendance: [
      ATTENDANCE_HEADER.slice(),
      ["T001", "Dr Asha Sharma", "2026-10-21", "", "", "", "", "", "", "", ""]
    ]
  });
  ctx.autoMarkAbsentAsLeave();
  const ids = ctx._sheets.Leaves.data.slice(1).map((r) => r[0]);
  assert.ok(ids.includes("T001"), "an unmarked attendance row must still get leave");
  assert.equal(ctx._sheets.Attendance.data[1][9], "Leave");
});
