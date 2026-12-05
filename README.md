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
