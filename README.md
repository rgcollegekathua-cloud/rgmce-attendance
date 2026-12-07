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
7. Enable `REQUIRE_FACE = yes` only after successful testing and administrator
   approval. Keep `REQUIRE_WIFI = no` (Wi-Fi is deferred and will reject marks if on).
8. To delete a teacher's biometrics, delete their row in the private `Faces` sheet.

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
