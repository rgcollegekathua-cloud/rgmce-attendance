# RGMCE Teacher Attendance — Simple MVP

A tiny attendance app for Rajiv Gandhi Memorial College of Education, Kathua.

- **Frontend:** plain HTML/CSS/JavaScript, hosted free on GitHub Pages (`docs/` folder)
- **Backend:** one Google Apps Script file (`apps-script/Code.gs`)
- **Storage:** one private Google Spreadsheet
- **Cost:** free tier only

Only `docs/` and `apps-script/` are needed for the live application.

## What it does

1. Teacher opens the app and enters their Teacher ID once.
2. Backend checks the ID against the private Teachers sheet and returns the name.
3. Teacher confirms the name. The ID is saved in the phone browser and is never
   shown on screen again.
4. Three clear actions: **Check In**, **Check Out** and **Mark Leave**.
   A compact **Attendance Status** card and a line under it explain the current
   state and the next permitted action.
5. Tapping Check In or Check Out asks for one GPS reading and sends the location
   plus its accuracy. The **server** re-checks both: accuracy must be within
   `MAX_ACCURACY_M` and the Haversine distance must be within `RADIUS_M`, so the
   phone alone cannot decide. Leave needs no location.
6. All three actions ask for confirmation before saving. While a request is
   running, the buttons are disabled so a double tap cannot submit twice.
7. Apps Script writes the row in Google Sheets with a server-generated time
   (Asia/Kolkata). Duplicate check-in/check-out/leave, check-out-before-check-in,
   leave-after-attendance, attendance-after-leave, out-of-hours marking and
   inactive teachers are all rejected on the server.

## Rules enforced on the server

| Rule | Behaviour |
|---|---|
| Opening hours | The college opens at 8:00 AM and closes at 3:00 PM IST |
| Check-in / Check-out hours | 08:00–14:59 IST only (server clock, not the phone clock) |
| Leave hours | 08:00–14:59 IST only, same window as check-in and check-out |
| Button states before check-in | Check In and Leave are enabled inside the window, Check Out is disabled |
| Button states after check-in | Check In and Leave are disabled, only Check Out stays enabled |
| Button states after 3 PM | Check In, Check Out and Leave are all disabled; they come back at 8:00 AM the next day |
| Check-in before check-out | Check Out is rejected until check-in exists for that day |
| One action per day | A second check-in, check-out or Leave is rejected with a clear message |
| Leave vs Attendance | Leave is rejected if attendance already exists, and vice versa |
| Attendance status | Check-in shows the server's status, `On time` or `Late`; Leave shows `Leave` |
| GPS evidence | Coordinates, accuracy and campus distance are re-checked on the server |
| Automatic leave | Teachers with no check-in and no leave by 3:00 PM are marked `Leave` by the scheduled trigger |
| Teacher ID privacy | Kept internally only; never rendered in the frontend |

The frontend never trusts the phone's clock. It takes the server's clock offset
from the `date` and `serverTime` fields of the `today` response (falling back to
the server's `attendanceOpen` flag), so a wrong phone clock or timezone cannot
enable an action the server would reject. The page keeps that offset and
refreshes it every minute, so the buttons switch themselves off at 3:00 PM and
come back at 8:00 AM the next day even if the page is left open.

The college location comes from the server only. If it cannot be loaded there is
no guessed fallback position: Check In and Check Out stay disabled with a clear
message and a **Retry location connection** button, while Leave keeps working
because it needs no location.

If today's attendance status cannot be loaded, all actions are paused and a
**Retry status** button appears, so the app never guesses from stale data. The
frontend uses the server's `date`, `serverTime` and `attendanceOpen` fields to
restore the state after a refresh and to switch the buttons off at 3:00 PM even
if the page is left open.

Requests have a 25-second timeout. Network failures, slow responses and invalid
server responses show a short, actionable message instead of a raw browser error.
A successful action is never followed by a duplicate success/error notification;
if the status refresh fails after a successful action, the success is kept and
the status card offers a retry.

## Automatic Leave trigger

An administrator must run `createAutoLeaveTrigger()` **once** from the Apps Script
editor and confirm on the **Triggers** page that one time-driven trigger exists for
`autoMarkAbsentAsLeave`. It runs daily around 3:30 PM IST, removes any previous
trigger for that job before creating a new one, and skips inactive teachers, anyone
who already checked in, and anyone already on leave. It never overwrites existing
attendance or leave rows.

## Optional face verification

Face verification is **off by default** (`REQUIRE_FACE = no`). When enabled, a
teacher must register their face once and the server compares each Check In/Check
Out against the stored template.

- **Enrollment (admin):** open `docs/admin-enroll.html`, enter the admin Teacher ID
  and the Teacher ID to enroll, tick consent and pass the admin face check. The
  admin must be listed in `ADMIN_TEACHER_IDS` in the `Config` sheet (comma
  separated) and have an enrolled face. Copy the generated link; it pre-fills the
  Teacher ID and one-time token on `docs/enroll.html`. Tokens expire after 15
  minutes and cannot be reused. The Apps Script helper
  `createEnrollmentToken('T001')` remains available as a fallback.
- **Capture:** the phone's front camera detects exactly one face, waits until the
  face is stable across consecutive frames for a ~1.5 second hold (resetting if it
  moves or changes size), then rechecks that exactly one face is still visible
  before computing a 128-dimension face template. The camera stops immediately.
- **Storage:** only the mathematical template is stored (in the private `Faces`
  sheet), never a photograph or video.
- **Server validation:** the descriptor must be exactly 128 finite numbers in a
  reasonable range, the template version must be supported, and the teacher must be
  active with a valid, unused, unexpired token and explicit consent. The stored
  `Consent At` must still be valid, there must be exactly one `Faces` row for the
  teacher, and `FACE_MATCH_THRESHOLD` must be a number from `0.35` to `0.6`.
- **Token safety:** the one-time token is retired only after the template saves, so
  a failed save can be retried with the same token. Retries reconcile with the
  previous attempt, so a partial write is repaired rather than duplicated and an
  already-saved template is not overwritten. If retirement fails, the page warns
  the administrator to revoke or replace the token.
- **Server check:** the Apps Script backend compares the submitted template with
  the enrolled one (Euclidean distance ≤ `FACE_MATCH_THRESHOLD`, default 0.6).
- **Local test, no writes:** the frontend exposes a **TEST FACE MATCH (NO WRITE)**
  panel only on `localhost` with `?localTest=1`. It calls `testFaceMatch`, which
  compares a capture with the stored template and writes no Attendance/Leaves rows.
  That action stays disabled unless `ENABLE_FACE_TEST = yes`, which must only be set
  on a separate test deployment — never on the production endpoint.

### Honest security limits of face verification

- Detection is **not** recognition, and browser-side capture is **not**
  spoof-proof. A video replay or virtual camera can defeat it.
- The capture check runs on the phone and **cannot be verified by the server**.
- The server only proves that a template close to the enrolled one was sent. A
  captured template can be replayed within its similarity range.
- This feature is a **deterrent and an audit aid, not strong authentication**.

## College Wi-Fi verification (gateway implemented, activation pending)

Browsers cannot be trusted for SSID, local IP or MAC, so Wi-Fi is proven by a
gateway instead. The browser calls a Cloudflare Worker
(`cloudflare/wifi-verify-worker.mjs`); the Worker reads the real public IP from
`CF-Connecting-IP`, checks it against a configurable allowlist, and mints a
short-lived, teacher-bound, single-use token signed with a shared secret. Apps
Script verifies that token server-side, so a direct call to the write endpoint
cannot bypass the check.

- The code is implemented and tested locally. It is **not activated** here.
- `REQUIRE_WIFI` stays `no` until the Worker is deployed, `WIFI_TOKEN_SECRET` is
  set in both the Worker and Apps Script Script Properties, the college's public
  IP is on `ALLOWED_IPS`, and the campus/mobile end-to-end check succeeds.
- Activation order: deploy the Worker -> set its variables/secret -> add the same
  secret to Apps Script -> set `WIFI_VERIFIER_URL` and publish the site -> verify
  from campus and mobile -> only then set `REQUIRE_WIFI = yes`.
- Maintain `ALLOWED_IPS` whenever the college's public egress IP/prefix changes; it is
  not assumed static. IPv4 and IPv6 CIDR are both supported. On an IPv6 network each
  device gets its own address, so list the campus prefix (e.g.
  `2409:40d5:8e:1aaa::/64`), never a single device's full IPv6 address.
- If `REQUIRE_WIFI = yes` without that setup, marks fail closed with a clear
  message; they are never silently bypassed.
- Automatic Leave is unaffected: `autoMarkAbsentAsLeave` runs from its existing
  trigger without any face or Wi-Fi evidence.
- See "College Wi-Fi verification (Cloudflare Worker gateway)" in `DEPLOYMENT.md`
  for the exact remaining manual steps.

## Security limits of this MVP (please read)

- Anyone who guesses a Teacher ID can mark attendance for it. There are no passwords yet.
- GPS evidence is re-checked on the server (accuracy + Haversine radius), but the
  coordinates still come from the phone and **can be spoofed**. Treat GPS as a
  deterrent and audit trail, not proof of physical presence.
- Face verification is optional and, even when on, is not strong authentication
  (see the limits above).
- Do not put real staff data in a public repository. The spreadsheet stays private;
  only the Apps Script web URL is public.

## Files

| File | Purpose |
|---|---|
| `docs/index.html` | The app page (served by GitHub Pages) |
| `docs/styles.css` | Mobile-friendly styling |
| `docs/app.js` | Teacher ID flow, GPS/face flow, action buttons |
| `docs/enroll.html` | One-time face enrollment page (token + consent) |
| `docs/admin-enroll.html` | Admin face check + enrollment-token generator |
| `docs/vendor/`, `docs/models/` | Version-pinned face-api library and models (~8 MB) |
| `apps-script/Code.gs` | The whole backend — paste into Google Apps Script |
| `apps-script/test/logic.test.mjs` | Local tests for the backend rules |
| `apps-script/test/frontend.test.mjs` | Local tests for the frontend button states and privacy |
| `DEPLOYMENT.md` | Step-by-step setup guide |

## Spreadsheet layout (created automatically by `setup()`)

**Teachers sheet:** `Teacher ID | Teacher Name | Active`

**Attendance sheet:** `Teacher ID | Teacher Name | Date | Arrival Time | Departure Time | Arrival Latitude | Arrival Longitude | Departure Latitude | Departure Longitude | Status | Hours Worked`

One row per teacher per date. Check-in creates the row, check-out updates it.
Raw history is never rewritten.

**Leaves sheet:** `Teacher ID | Teacher Name | Date | Leave Time | Marked At`

**Faces sheet** (created by `setup()`, private): `Teacher ID | Face Template |
Face Registered At | Template Version | Consent At`. Only the numeric template is
stored — no photographs. Delete a row to remove a teacher's biometric data.

**Config sheet:** `Key | Value` with `COLLEGE_LAT`, `COLLEGE_LNG`, `RADIUS_M`,
`MAX_ACCURACY_M`, `LATE_AFTER`, `REQUIRE_FACE`, `REQUIRE_WIFI`,
`FACE_MATCH_THRESHOLD`, `ENABLE_FACE_TEST`, `WIFI_TOKEN_TTL_S`,
`ADMIN_TEACHER_IDS`. Edit these values directly in the sheet — no code change
needed. `ADMIN_TEACHER_IDS` is a comma-separated allowlist for the frontend admin
token generator; leave it blank to disable that action. The confirmed campus
coordinates are `32.40467558, 75.50894737`. `REQUIRE_FACE`, `REQUIRE_WIFI` and
`ENABLE_FACE_TEST` all default to `no`.

> **Radius/accuracy discrepancy:** the current configuration uses `RADIUS_M = 200`
> and `MAX_ACCURACY_M = 250`, while an earlier project configuration used `100` and
> `150`. Do not change these automatically; the administrator must confirm the
> intended values. Existing `Config` rows are never overwritten by `setup()`.

## Local checks that were run

- `node --check docs/app.js` — pass
- `node --check` on a temporary `.js` copy of `apps-script/Code.gs` — pass
- `npm run test:appscript` — local tests for the backend rules and frontend
  behaviour

The full Apps Script backend still needs a live deployment and a real phone test;
local tests cannot prove the live Google Sheets integration works.

## Not yet tested (needs your Google account / a phone)

- Real Apps Script deployment and web app URL
- Real GPS radius check on an actual Android/iPhone
- End-to-end flow with a real spreadsheet

See `DEPLOYMENT.md` for the setup steps.
