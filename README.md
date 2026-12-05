# Isolated Firebase sync check (public test page)

This GitHub Pages site is a small, public **test-only** Firebase smoke-test page. It is not a copy of, link to, or deployment of the production dashboard. Use only the fixed synthetic fixture in `test-data.synthetic.json`.

## Safety boundaries

- The app hard-rejects any Firebase project except `enoch-command-center-test-2` and its exact Firebase auth domain.
- Browser storage is never read or written. There is no free-form data entry, import, or export.
- Sign-in is restricted in the UI to the verified owner account `enochmuuo691@gmail.com`; Firestore rules must enforce owner verification independently.
- Reads show only the revision and whether the cloud document exactly matches the synthetic fixture. If the cloud doc contains anything else, the app refuses to write.
- No write occurs on page load or sign-in. The owner must press the test button and confirm; it writes only the published synthetic fixture and verifies a read-back.
- Firebase web config is public client config, not an admin credential. Never add service-account keys, tokens, real dashboard records, or recovery data.

## Run the smoke test

1. Use the verified owner Google account. The Firebase test project must have Google sign-in and Firestore configured, and its owner-only rules deployed.
2. Add the deployed Pages host to Firebase Authentication's authorized domains.
3. Open the page, sign in, and use **Read test status**. If it reports an existing non-harness document, stop; the app will not overwrite it.
4. Only if the document is absent or exactly the published fixture, press **Run synthetic write + read-back test** and confirm. A passing result reports the new revision.

This test validates a synthetic Firebase write/read path only. It does not validate the production dashboard, recovery, or multi-device behavior. Do not deploy these files as the live dashboard.


## Chromium browser-session end-to-end tests

`npm run test:browser-e2e` runs the candidate sync integration in headless Chromium, with two independent browser contexts and separate local storage. The test copy under `candidate-sync/` uses the candidate cloud-sync and safeguard modules; its test-only config is the approved staging-shaped project ID, a synthetic owner, and a localhost-only Firebase-shaped adapter. The adapter persists synthetic documents in the test process and exercises revision compare-and-set, listener changes, failed transport, offline/reconnect, and first-sync choices without importing Firebase SDKs or contacting Firebase. Requests from the browser to any origin other than the ephemeral local test server are aborted and fail the test. It is not a live Firebase/emulator integration; Firestore security rules remain covered separately by the emulator test. No production config or dashboard data is included.
