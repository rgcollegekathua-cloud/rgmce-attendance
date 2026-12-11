# RGMCE Teacher Attendance System

Teacher attendance app for Rajiv Gandhi Memorial College of Education, Kathua (J&K).

- **Frontend:** plain HTML/CSS/JavaScript in `docs/`, hosted on GitHub Pages
- **Backend:** Google Apps Script in `apps-script/Code.gs`
- **Storage:** a private Google Spreadsheet
- **Cost:** free tier only

## Documentation

- [`MVP-README.md`](MVP-README.md) - what the app does and the rules it enforces
- [`DEPLOYMENT.md`](DEPLOYMENT.md) - step-by-step deployment guide

## Project layout

| Path | Purpose |
|---|---|
| `docs/` | The app page served by GitHub Pages (HTML, CSS, JS, logo) |
| `docs/enroll.html` | One-time admin face enrollment page (token + consent) |
| `docs/vendor/`, `docs/models/` | Version-pinned face-api library and models (~8 MB) |
| `apps-script/Code.gs` | The whole backend - paste into Google Apps Script |
| `apps-script/test/` | Local tests for backend rules and frontend behaviour |
| `package.json` | Test script only |

## Before going live

1. Create or identify the spreadsheet, then back it up (File → Make a copy).
2. Paste `apps-script/Code.gs` into Apps Script and run the temporary `runSetup()`
   wrapper described in `DEPLOYMENT.md` (Run does not prompt for arguments). Never
   run setup against production without the backup and administrator approval.
3. Deploy the Web App, then point `docs/app.js` and `docs/enroll.html` at its URL.
4. Run `createAutoLeaveTrigger()` once and verify it on the Triggers page.
5. Test locally (serve `docs/` on `localhost`) and then on a phone using a separate
   test spreadsheet/deployment. Never enlarge the production radius for remote testing.
6. Enroll one teacher with a one-time token while `REQUIRE_FACE = no`.
7. Enable `REQUIRE_FACE = yes` only after every active teacher is enrolled and the
   administrator approves (run `getFaceEnrollmentCoverage()` first). Keep
   `REQUIRE_WIFI = no` until the Cloudflare Worker gateway is deployed and verified
   end to end (see `DEPLOYMENT.md`; marks fail closed if enabled early).
8. To delete a teacher's biometrics, delete their row in the private `Faces` sheet.

## Wi-Fi gateway (implemented, not yet activated)

Wi-Fi is proven by a Cloudflare Worker (`cloudflare/wifi-verify-worker.mjs`), not by
anything the browser reports. The Worker reads the real public IP
(`CF-Connecting-IP`), checks the configurable `ALLOWED_IPS` allowlist, and returns a
short-lived, teacher-bound, single-use token signed with `WIFI_TOKEN_SECRET`. Apps
Script verifies the token server-side, so a direct write request cannot bypass it
when `REQUIRE_WIFI = yes`.

- Set `CONFIG.WIFI_VERIFIER_URL` in `docs/app.js` to the deployed Worker:
  `https://rgmce-attendance-gateway.ramsinghmhomad.workers.dev`.
- Store the same `WIFI_TOKEN_SECRET` in the Worker (as a Secret) and in Apps Script
  Script Properties. Never commit it.
- Update `ALLOWED_IPS` whenever the college's public egress IP changes; it is not
  assumed to be static.
- Activation order: deploy the Worker and set its variables -> add the secret to
  Apps Script -> set `WIFI_VERIFIER_URL` and deploy the site -> verify from campus
  and from mobile data -> only then set `REQUIRE_WIFI = yes`.
- Keep `REQUIRE_WIFI = no` until that end-to-end check passes; marks fail closed if
  it is enabled early. Full steps: `DEPLOYMENT.md`.

Automatic Leave is independent of these gates: `autoMarkAbsentAsLeave` keeps
running from its existing trigger without any face or Wi-Fi evidence.

## Safety limits

- The backend re-checks GPS accuracy and campus distance with the Haversine
  formula, but phone coordinates can still be spoofed — GPS is a deterrent and
  audit trail, not proof of presence.
- Face verification is optional and not spoof-proof; it is not strong biometric
  authentication.
- Face marking re-checks consent, requires exactly one `Faces` row per teacher, and
  rejects a `FACE_MATCH_THRESHOLD` outside 0.35-0.6. Enrollment tokens are retired
  only after the template saves, and retries repair a partial write instead of
  duplicating or overwriting the template.
- The spreadsheet stays private; only the Apps Script web URL is public.

## Tests

```bash
npm run test:appscript
```
