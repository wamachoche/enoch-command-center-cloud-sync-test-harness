# Isolated Firebase Sync Test Harness

**Public test page. Synthetic records only. Not the production dashboard.** This repository is a separate, test-only copy of the dashboard prepared for browser-based Firebase sync verification. The runtime guard accepts only Firebase project `enoch-command-center-test-2`; the app uses the separate browser-storage key `enoch-cc-test-data` and is not linked to the production dashboard or its local data.

## Test project and allowed configuration

The checked-in `firebase-config.test.mjs` contains the public Firebase Web app config for `enoch-command-center-test-2`. Firebase Web config is public client configuration, not an admin/service-account credential. The runtime validates the project ID and auth domain before Firebase initialization; the named app is `cc-enoch-command-center-test-2`. No service account or admin key belongs in this repository.

The sign-in flow and `firestore.rules` allow only the verified owner account `enochmuuo691@gmail.com` and `/users/{uid}/dashboard/state`. Firestore rules deny collection listing and deletes, and validate the dashboard document shape. Do not use real dashboard entries here; use `test-data.synthetic.json` or clearly synthetic edits only.

## Hosting and Firebase Auth domain

This static site may be hosted publicly with GitHub Pages. Public visibility is intentional for the temporary test page; the test data file contains only synthetic content. GitHub Pages hosting does not itself grant Firestore access. Before Google popup sign-in will work from the published site, add its Pages hostname (for example, `wamachoche.github.io`) to **Authentication → Settings → Authorized domains** in the test project `enoch-command-center-test-2` only. Do not add or configure the production project. Publish `firestore.rules` to the test project before attempting a cloud sync.

## Local run

Serve from this directory over localhost:

```sh
python -m http.server 8000 --bind 127.0.0.1
```

Open `http://localhost:8000/` in a fresh browser profile. For local Google popup sign-in, `localhost` must be authorized in the **test project**. The local store key is `enoch-cc-test-data`, distinct from the production dashboard key.

## Synthetic end-to-end flow

1. Import `test-data.synthetic.json` (or create only clearly synthetic records) and confirm the task title is `Synthetic Firebase sync check`.
2. Sign in with the owner account. With no cloud copy, choose **Enable sync** explicitly. Verify status reaches **Synced** with revision 1.
3. Refresh and confirm the same synthetic task remains. For multi-device checks, use isolated browser profiles and distinct synthetic edits to exercise conflict/merge review.
4. To reset, remove only the test-project document `users/{uid}/dashboard/state` in the Firebase console for `enoch-command-center-test-2`, then clear only `enoch-cc-test-data` in the isolated browser profile. Client-side delete is intentionally denied by rules.

## Safety and automated tests

- `test-project-guard.mjs` requires project ID exactly `enoch-command-center-test-2` and auth domain exactly `enoch-command-center-test-2.firebaseapp.com`; `cloud-sync.js` validates again before Firebase initialization.
- `tests/test-project-guard.test.mjs` proves a production project ID/auth domain is rejected.
- Local saves, import backups and recovery use only `enoch-cc-test-data`.
- `node --test tests/*.test.mjs` runs offline tests for synchronization logic, import/local-store safety and the project guard; tests do not contact Firebase.
- Do not publish private recovery data, real entries, credentials, or production dashboard files. Keep the production repository and original candidate untouched.
