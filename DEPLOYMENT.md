# Deployment Guide — RGMCE Teacher Attendance MVP

Follow these steps in order. No coding is needed. Everything used here is free.

> **Work locally only until each step is verified.** Do not enable face or Wi-Fi
> verification on the live spreadsheet until it has been tested on a separate test
> spreadsheet and approved by the administrator.

## Updating an existing installation

Always update in this order:

1. **Back up the data.** In Google Sheets, use **File → Make a copy** and keep the
   copy until the update has been tested. Do not run `setup()` against the live
   spreadsheet without that backup and administrator approval.
2. **Update and verify the backend.** Copy the new `apps-script/Code.gs` into the
   Apps Script editor, then create a new deployment version (Step 4). Test the
   `config`, `identify` and `today` actions with a test Teacher ID.
3. **Publish the frontend last.** Only after the backend is live and verified,
   upload the new `docs/` files to GitHub Pages.

If the frontend is published first, it may call actions or expect response fields
that the old backend does not provide yet.

## Step 1 — Create the spreadsheet

1. Go to <https://sheets.google.com> and sign in with the college Google account
   (use a college account, not a personal one, so it survives staff changes).
2. Create a new spreadsheet. Name it `RGMCE Attendance`.
3. Copy the spreadsheet ID from the address bar:
   `https://docs.google.com/spreadsheets/d/`**`THIS_PART`**`/edit`
4. Keep this tab open. Leave the spreadsheet empty — the script will create the sheets.

## Step 2 — Create the Apps Script backend

1. Go to <https://script.google.com> and sign in with the **same** Google account.
2. Click **New project**. Rename it `RGMCE Attendance Backend`.
3. Delete everything in the code editor.
4. Open `apps-script/Code.gs` from this repository, copy **all** the text, paste it in.
5. Click **Save** (Ctrl+S).

## Step 3 — Connect the spreadsheet

### 3a. Create a temporary setup wrapper

Apps Script's **Run** button does **not** prompt for function arguments. A function
that needs a spreadsheet ID therefore has to be called from a small wrapper:

1. At the very bottom of `Code.gs` in the editor, add:

   ```javascript
   // Temporary helper - delete after setup succeeds.
   function runSetup() {
     setup('YOUR_SPREADSHEET_ID');
   }
   ```

2. Replace `YOUR_SPREADSHEET_ID` with the ID copied in Step 1 (keep the quotes).
3. Save, then choose `runSetup` in the function dropdown and click **Run**.
4. Google asks for permission — **Review permissions** → choose your account →
   **Advanced** → **Go to project (unsafe)** → **Allow**. (The warning appears
   because the script is your own and unverified; it is safe.)
5. When it finishes, the `Teachers`, `Attendance`, `Leaves`, `Faces` and `Config`
   sheets exist. Delete the `runSetup` wrapper afterwards if you prefer.

`setup()` is safe to re-run: it only creates missing sheets/rows and never
overwrites `Teachers`, `Attendance` or `Leaves` data.

### 3b. Enter staff and check the configuration

1. In `Teachers`, replace the sample row with your real staff:
   - `Teacher ID` — e.g. `T001`, `ASHA01` (any code you choose)
   - `Teacher Name` — full name
   - `Active` — `yes` or `no`
2. In `Config`, confirm:
   - `COLLEGE_LAT` = `32.40467558`, `COLLEGE_LNG` = `75.50894737`
     (the confirmed campus coordinates; the backend calculates distance itself).
   - `RADIUS_M` — how far from the campus centre a teacher may stand.
   - `MAX_ACCURACY_M` — how precise the phone's GPS must be.
   - `LATE_AFTER` — the on-time/late threshold (default `10:00`).
   - `REQUIRE_FACE` and `REQUIRE_WIFI` — both must be `no` at this stage.

> **Administrator decision required — radius/accuracy discrepancy.**
> This guide and the current `CONFIG_DEFAULTS` use **200 m** radius and **250 m**
> maximum accuracy, while an earlier project configuration used **100 m** and
> **150 m**. The two values must not be chosen automatically. Confirm the intended
> production values with the administrator before the first live day. If the
> `Config` sheet already contains these keys, its existing values are preserved;
> edit them only after approval.

## Step 4 — Publish the web app

1. In Apps Script, click **Deploy** > **New deployment**.
2. Click the gear icon → choose **Web app**.
3. Description: `v1`. Execute as: **Me**. Who has access: **Anyone**.
4. Click **Deploy** and copy the **Web app URL**
   (`https://script.google.com/macros/s/.../exec`). Keep it safe.

Every time you change `Code.gs` later, you must redeploy
(**Deploy** > **Manage deployments** → edit → **Version: New version** → **Deploy**).
Without this step the live app keeps running the old code, which is why a
backend change is not visible on the phones until the redeploy is done.

**Deploy the backend first, then publish the frontend.** The frontend expects the
`leave` action and the `attendanceOpen` / `serverTime` fields in the `today`
response. If the frontend goes live first, **MARK LEAVE** fails and the buttons
fall back to the phone's clock until the backend catches up.

## Step 5 — Create the automatic Leave trigger

Teachers who have no check-in and no leave by 3:00 PM IST should be marked
`Leave` automatically.

1. In the Apps Script editor, choose `createAutoLeaveTrigger` in the function
   dropdown and click **Run** **once**.
2. Open the **Triggers** page (clock icon in the left sidebar). Confirm there is
   exactly one time-driven trigger for `autoMarkAbsentAsLeave` (daily, ~3:30 PM
   IST).
3. Running `createAutoLeaveTrigger()` again is safe: it deletes any existing
   trigger for that function before creating a new one, so duplicates are not
   created.
4. The job skips inactive teachers, skips anyone who has already checked in or is
   already on leave, and never rewrites existing attendance/leave records.

## Step 6 — Connect the frontend

1. Open `docs/app.js` in this repository.
2. Find the `ENDPOINT` setting near the top and make sure it contains your Web
   app URL:
   `ENDPOINT: "https://script.google.com/macros/s/..../exec"`
3. Keep `docs/enroll.html` in sync — it has the same endpoint near the top.
4. Save the files. This URL is public and is not a secret; the spreadsheet stays
   private.

## Step 7 — Publish on GitHub Pages

1. Create a free GitHub account / repository (e.g. `rgmce-attendance`) and upload
   this project folder. Only `docs/` and `apps-script/` are needed for the live app.
2. On GitHub, open the repository → **Settings** → **Pages**.
3. Source: **Deploy from a branch**. Branch: `main`, folder: **`/docs`**. Save.
4. Wait 2 minutes. Your app is now at:
   `https://YOUR-USERNAME.github.io/YOUR-REPO/`

   **Important:** the repository must be **public** for free GitHub Pages.
   Nothing secret lives in `docs/` — only the web app URL, which teachers need anyway.

## Step 8 — Test locally, then on a real phone

Test on a **separate test spreadsheet and a separate Apps Script deployment**
first. Do **not** enlarge the production radius to test from home; that weakens
the real campus check. If you need a remote test, point a local copy of `app.js`
at the test deployment.

1. Locally, serve `docs/` over `http://localhost` (for example
   `python -m http.server` inside `docs/`) and confirm the page loads and the
   config call succeeds. Camera features need a secure context: `localhost` is
   allowed, and GitHub Pages is HTTPS.
2. Open the GitHub Pages link (or the test deployment URL) on a phone.
3. Enter one of the Teacher IDs you created, then confirm the name.
4. Stand on campus, tap **Check In**, and allow location access.
5. Check the spreadsheet — a new row appears with today's date/time and a status of
   **On time** or **Late** (not a generic "Present"). The app shows the same status.
6. Tap **Check Out** later and confirm the same row updates.
7. Tap **Mark Leave** on a day you want to record leave — no location needed, but it
   must be within hours and is confirmed before saving.

### If something goes wrong on the phone

- **Location permission denied:** allow location access for the site, then retry.
- **Outside campus or poor GPS accuracy:** move to an open area on campus and try
  again. The server rejects out-of-radius or weak-accuracy readings with a message.
- **Campus location could not be loaded:** Check In/Check Out stay disabled and a
  **Retry location connection** button appears. Leave still works.
- **Attendance status could not be loaded:** tap **Retry status**.
- **Slow or failed request:** wait for the progress message to clear and try once.

## Optional — enable face verification

Face verification ships **disabled** (`REQUIRE_FACE = no`). Do not enable it
globally until **every active teacher** has a usable template. With only T002
enrolled, keep it off: enabling now would block every other teacher. `setup()`
adds a private `Faces` sheet and the new `Config` keys; existing data is untouched.

1. **Face assets are bundled (already in the repo).** `docs/vendor/face-api.js` and
   `docs/models/*` are version-pinned (`@vladmandic/face-api` 1.7.15, ~8 MB).
   To refresh them, re-download the same files from the pinned jsDelivr version.
   `docs/` must stay public so GitHub Pages can serve these files.
2. **Enroll one teacher while `REQUIRE_FACE = no`:**
   - In the Apps Script editor add a temporary helper and run it once:
     `function makeToken() { return createEnrollmentToken('T001'); }`
   - Copy the returned token. It is valid for **15 minutes** and works **once**.
   - Open `https://YOUR-SITE/enroll.html`, enter the Teacher ID and token, tick the
     consent box, and capture the face (one face, hold still until captured).
   - The template is saved in the private `Faces` sheet.
3. **Test with the gate off:** check in normally with `REQUIRE_FACE = no`.
4. **Enable the gate only after successful testing and approval:** set
   `REQUIRE_FACE = yes` in `Config` (no redeploy needed). Then test:
   - enrolled face → accepted;
   - a different face → rejected;
   - no face / camera denied → rejected.
5. To re-enroll, generate a new token (old templates are replaced for that teacher).

### Create enrollment tokens from the frontend (no Apps Script needed)

An active admin can create tokens from `docs/admin-enroll.html`:

1. Add a `Config` row `ADMIN_TEACHER_IDS` with one or more Teacher IDs, comma
   separated (for example `T007` or `T001, T007`). This row is the allowlist for
   the frontend admin action. Leave it blank to disable the action.
2. Make sure the admin's own face is already enrolled with valid consent.
3. Open `https://YOUR-SITE/admin-enroll.html`, enter the admin Teacher ID and the
   Teacher ID to enroll, tick the consent box, and pass the face check.
4. Copy the generated enrollment link and send it to the teacher. The token is
   bound to that teacher, expires in **15 minutes** and works **once**.
5. The link pre-fills the Teacher ID and token on `docs/enroll.html`; the teacher
   still ticks consent and captures their face.

The action checks the `ADMIN_TEACHER_IDS` allowlist, that the admin is active, and
that the admin's face matches their stored template. It returns a generic “Admin
verification failed” message for any admin check failure. If `ADMIN_TEACHER_IDS`
is missing/blank, the action is disabled. `createEnrollmentToken()` remains as an
Apps Script fallback.

### Check coverage before enabling globally

Run `getFaceEnrollmentCoverage()` in the Apps Script editor. It returns
`{ ok, total, enrolled, missing, invalid }` and changes nothing. Set
`REQUIRE_FACE = yes` only when `ok` is `true` for all active teachers. If it is
enabled early, teachers with no/invalid template are rejected (fail-safe) rather
than silently allowed through, but the requirement is to enroll everyone first.

### Local face match test (never on production)

The frontend shows a **TEST FACE MATCH (NO WRITE)** panel only on `localhost` with
`?localTest=1` (or a local HTTPS tunnel used for phone testing). It calls the
`testFaceMatch` action, which compares a capture with the stored template and
**never writes Attendance or Leaves**.

`testFaceMatch` is a matching oracle, so it is **disabled** unless
`ENABLE_FACE_TEST = yes` in `Config` (default `no`). Keep it `no` on the live
deployment. To test on a phone, deploy a **separate test backend copy** pointed at a
**test spreadsheet**, set `ENABLE_FACE_TEST = yes` there, and point a local copy of
`docs/app.js` at that test Web App URL. Never enable it on the production endpoint.

### Delete a teacher's face template

Delete that teacher's row in the private `Faces` sheet. No raw photographs are kept.
To turn the feature off entirely, set `REQUIRE_FACE = no` (or delete the `Faces`
sheet after a backup).

### Consent, access and retention

- **Consent:** the enrollment page records a consent timestamp (`Consent At`) and
  refuses to save a template unless the consent box is ticked.
- **Consent at marking time:** the `Consent At` value is re-checked on every mark.
  Only an affirmative value (`yes`, `true`, `1`, `on`, `accepted`, `granted`,
  `consented`), a positive number, or a real date/timestamp is accepted. Blank,
  `pending`, `n/a`, `no`, `false`, `0`, `withdrawn`, `revoked`, `declined` and any
  unrecognised text blocks face marking until the administrator resolves it.
- **Duplicates:** keep exactly one `Faces` row per Teacher ID. More than one row
  blocks marking and re-enrollment until the duplicate is removed.
- **Threshold:** `FACE_MATCH_THRESHOLD` must be a number from `0.35` to `0.6`.
  A blank value uses `0.6`; non-numeric or out-of-range values block marking with
  a configuration error instead of being accepted silently.
- **Enrollment token:** the token is only retired after the template saves. If a
  save fails, the same token can be retried until it expires. A retry is matched
  to the previous attempt so it repairs the same row instead of creating a
  duplicate, and never overwrites a template that was already saved. If the token
  cannot be retired after a successful save, the page shows a warning and the
  administrator should revoke or replace it.
- **Access:** the spreadsheet stays private; the template is never sent to a browser.
- **Retention:** only the mathematical 128-value template is stored.
- **Deletion:** removing the `Faces` row removes the biometric data.

### Security limitations (must be communicated)

- The browser capture is **not spoof-proof**; a video replay or virtual camera can
  defeat it. The capture requires one face to remain stable across consecutive
  frames for a ~1.5 second hold, resets if the face moves or changes size, and
  rechecks that exactly one face is still visible before using the descriptor.
  This reduces accidental captures but does not stop a determined replay.
- The server only compares a submitted vector with the enrolled template. A direct
  API caller can submit a fabricated descriptor, so this is **a deterrent and an
  audit aid, not strong biometric authentication**.
- Never describe the system to staff as fully secure or spoof-proof.

## GPS limitation (must be communicated)

The backend independently calculates distance with the Haversine formula, rejects
weak accuracy, and rejects coordinates outside the configured radius. However, the
coordinates still come from the phone and **can be spoofed**. Treat GPS as a
deterrent and an audit trail, not proof of physical presence.

## College Wi-Fi verification (Cloudflare Worker gateway)

Wi-Fi is verified **server-side from the real connecting public IP**, never from
anything the browser reports (SSID, local IP or MAC). The flow is:

1. The browser calls the gateway Worker (`cloudflare/wifi-verify-worker.mjs`).
2. Cloudflare sets `CF-Connecting-IP` to the true public IP of the connection; a
   page script cannot forge it.
3. If that IP is on the configurable `ALLOWED_IPS` list, the Worker mints a
   short-lived token bound to the Teacher ID and signed with
   `WIFI_TOKEN_SECRET` (HMAC-SHA256).
4. Apps Script verifies the token server-side: signature, teacher binding,
   expiry, and a single-use nonce. A direct call to the Apps Script write
   endpoint has no valid token, so the Wi-Fi check cannot be bypassed.

### What is already implemented locally
- `cloudflare/wifi-verify-worker.mjs` - the gateway (allowlist + token minting).
- Apps Script `verifyWifiEvidence_` - HMAC/claims/nonce verification; fails
  closed when the server secret is missing.
- Frontend `verifyCollegeWifi` - fetches the token and sends it with the mark.
- Regression tests cover the gate, forgery, wrong teacher, expiry, the TTL cap,
  replay, a missing secret, and direct-endpoint bypass.

### Remaining manual setup (cannot be done from this repo alone)
1. Create a Cloudflare account, install Wrangler, and deploy the Worker in
   `cloudflare/wifi-verify-worker.mjs` (module syntax).
2. Set Worker secrets/variables:
   - `WIFI_TOKEN_SECRET` - long random value (for example `openssl rand -hex 32`).
   - `ALLOWED_IPS` - the college's public egress IP(s), comma/space separated.
     IPv4 and IPv6 CIDR are both allowed (for example `203.0.113.0/24` or
     `2409:40d5:8e:1aaa::/64`). On IPv6 every device has its own address, so list
     the campus prefix, not one phone's full address. This is configurable and is
     **not assumed static** - update it when the ISP changes the prefix.
   - `TOKEN_TTL_SECONDS` - optional, 30-600, default 120. Do not exceed the
     backend `WIFI_TOKEN_TTL_S` value.
   - `ALLOWED_ORIGIN` - optional, set to the GitHub Pages origin.
3. In Apps Script: Project Settings -> Script Properties -> add
   `WIFI_TOKEN_SECRET` with the **same** value as the Worker.
4. Paste the deployed Worker URL into `CONFIG.WIFI_VERIFIER_URL` in
   `docs/app.js` and redeploy the site.
5. From a campus device, load a "what is my IP" page to find the college's real
   public egress IP and put it in `ALLOWED_IPS`.
6. Verify end to end: from campus Wi-Fi the gateway returns a token and a mark
   succeeds; from mobile data it returns 403 and the mark is rejected. Only then
   set `REQUIRE_WIFI = yes` in `Config`.

Until steps 1-6 are done, keep `REQUIRE_WIFI = no`. If it is set to `yes` without
the secret/gateway, every mark fails closed with a clear configuration message; it
never silently passes. Do not claim Wi-Fi works until the step 6 check succeeds.

Automatic Leave is independent of face and Wi-Fi: `autoMarkAbsentAsLeave` keeps
running from its existing time-driven trigger without any descriptor or Wi-Fi token.
Do not add face/Wi-Fi requirements to that handler.

## Ongoing tasks (the admin's routine)

- Add/remove staff and flip `Active` to `no` in the `Teachers` sheet.
- Adjust `RADIUS_M`, `MAX_ACCURACY_M`, `LATE_AFTER`, or the coordinates in
  `Config` only after approval — changes take effect immediately, no redeploy.
- To fix a wrong entry, edit the cell in the `Attendance` sheet directly.
- A missed leave can be added by hand to the `Leaves` sheet:
  `Teacher ID | Teacher Name | Date | Leave Time | Marked At`.
- Keep a routine backup (File → Make a copy) and verify the `autoMarkAbsentAsLeave`
  trigger is still listed on the Triggers page.
