import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { firebaseConfig } from './firebase-config.test.mjs';
import { TEST_PROJECT_ID, validateTestFirebaseConfig } from './test-project-guard.mjs';
import { OWNER_EMAIL, OWNER_UID, WRONG_USER_APP_NAME, classifyAlternateUser, isEligibleAlternateUser, classifyReadOutcome, safeSignInDiagnostic } from './wrong-user-read-safety.mjs';

const pageScript = await readFile(new URL('./wrong-user-read.js', import.meta.url), 'utf8');
const pageHtml = await readFile(new URL('./wrong-user-read.html', import.meta.url), 'utf8');

function runPageWithFirebaseMocks(source, signInUser = {
  email: 'alternate@example.test',
  emailVerified: true,
  providerData: [{ providerId: 'google.com' }]
}) {
  const elements = new Map();
  for (const selector of ['#status', '#sign-in', '#read-test', '#sign-out']) {
    elements.set(selector, {
      textContent: '',
      dataset: {},
      disabled: false,
      listeners: {},
      classList: { toggle() {} },
      addEventListener(type, callback) { this.listeners[type] = callback; }
    });
  }
  const inMemory = Object.freeze({ kind: 'mock-in-memory-persistence' });
  const browserResolver = Object.freeze({ kind: 'mock-browser-popup-resolver' });
  const calls = { authOptions: null, popupAuth: null, providerParameters: null, reads: 0, signOuts: 0 };
  const executable = source.split('\n').filter(line => !line.startsWith('import ')).join('\n');
  const context = {
    firebaseConfig,
    TEST_PROJECT_ID,
    validateTestFirebaseConfig,
    OWNER_UID,
    WRONG_USER_APP_NAME,
    classifyAlternateUser,
    isEligibleAlternateUser,
    classifyReadOutcome,
    safeSignInDiagnostic,
    inMemoryPersistence: inMemory,
    browserPopupRedirectResolver: browserResolver,
    initializeApp(config, name) { return { config, name }; },
    initializeAuth(_app, options) {
      calls.authOptions = options;
      return { currentUser: null, popupResolver: options.popupRedirectResolver ?? null };
    },
    GoogleAuthProvider: class GoogleAuthProvider {
      setCustomParameters(parameters) { calls.providerParameters = parameters; }
    },
    async signInWithPopup(auth) {
      calls.popupAuth = auth;
      if (!auth.popupResolver) throw Object.assign(new Error('No popup resolver'), { code: 'auth/argument-error' });
      auth.currentUser = signInUser;
      return { user: signInUser };
    },
    async signOut(auth) { calls.signOuts += 1; auth.currentUser = null; },
    getFirestore() { return {}; },
    doc(...parts) { return parts; },
    async getDocFromServer() { calls.reads += 1; throw { code: 'permission-denied' }; },
    document: { querySelector(selector) { return elements.get(selector); } }
  };
  vm.runInNewContext(executable, context, { filename: 'wrong-user-read.js' });
  return { elements, calls, inMemory, browserResolver };
}

test('only verified Google identities distinct from the owner are eligible', () => {
  const alternate = { email: 'alt@example.test', emailVerified: true, providerData: [{ providerId: 'google.com' }] };
  assert.equal(classifyAlternateUser({ email: ` ${OWNER_EMAIL.toUpperCase()} `, emailVerified: true, providerData: [{ providerId: 'google.com' }] }), 'owner');
  assert.equal(classifyAlternateUser({ email: 'alt@example.test', emailVerified: false, providerData: [{ providerId: 'google.com' }] }), 'unverified');
  assert.equal(classifyAlternateUser({ email: 'alt@example.test', emailVerified: true, providerData: [{ providerId: 'password' }] }), 'not-google');
  assert.equal(classifyAlternateUser({ email: 'alt@example.test', emailVerified: true, providerData: [{}] }), 'unknown');
  assert.equal(classifyAlternateUser({ email: 'alt@example.test', emailVerified: true }), 'incomplete');
  assert.equal(classifyAlternateUser({ email: '', emailVerified: true, providerData: [{ providerId: 'google.com' }] }), 'incomplete');
  assert.equal(classifyAlternateUser(null), 'incomplete');
  assert.equal(isEligibleAlternateUser(alternate), true);
  assert.equal(isEligibleAlternateUser({ email: 'alt@example.test', emailVerified: true, providerData: [{ providerId: 'password' }] }), false);
  assert.equal(isEligibleAlternateUser(null), false);
});

test('only an explicit Firestore permission denial is PASS', () => {
  assert.equal(classifyReadOutcome(null, { code: 'permission-denied' }), 'PASS');
  assert.equal(classifyReadOutcome(null, { code: 'unavailable' }), 'INCONCLUSIVE');
  assert.equal(classifyReadOutcome({}, null), 'FAIL');
  assert.equal(classifyReadOutcome(null, null), 'INCONCLUSIVE');
});

test('valid Firebase Auth codes are shown without raw details', () => {
  for (const code of ['auth/popup-blocked', 'auth/network-request-failed', 'auth/unknown', `auth/${'a'.repeat(64)}`]) {
    const diagnostic = safeSignInDiagnostic({ code, message: 'PRIVATE RAW ERROR', email: 'private@example.com' });
    assert.equal(diagnostic, `Firebase Auth error (${code}). No document was read; nothing was changed.`);
    assert.equal(diagnostic.includes('PRIVATE RAW ERROR'), false);
    assert.equal(diagnostic.includes('private@example.com'), false);
  }
});

test('non-auth exceptions expose only a known exception class, never code or message', () => {
  const diagnostic = safeSignInDiagnostic({ code: 'firestore/permission-denied', name: 'TypeError', message: 'SECRET DETAIL', email: 'private@example.com' });
  assert.equal(diagnostic, 'Sign-in did not complete. Non-auth exception class: TypeError. No document was read; nothing was changed.');
  assert.equal(diagnostic.includes('firestore/permission-denied'), false);
  assert.equal(diagnostic.includes('SECRET DETAIL'), false);
  assert.equal(diagnostic.includes('private@example.com'), false);
  assert.match(safeSignInDiagnostic({ name: 'PrivateAccount@example.com', message: 'SECRET' }), /class: unknown\./);
});

test('malformed auth codes, overlong codes, and hostile error objects are not exposed', () => {
  for (const code of ['auth/', 'auth/a'.repeat(65), 'auth/Bad_Code', 'auth/ok\nSECRET']) {
    const diagnostic = safeSignInDiagnostic({ code, name: 'FirebaseError', message: 'SECRET DETAIL' });
    assert.doesNotMatch(diagnostic, /auth\//);
    assert.doesNotMatch(diagnostic, /SECRET/);
    assert.match(diagnostic, /class: FirebaseError\./);
  }
  const hostile = Object.defineProperty({}, 'code', { get() { throw new Error('SECRET'); } });
  assert.equal(safeSignInDiagnostic(hostile), 'Sign-in did not complete. Diagnostic unavailable. No document was read; nothing was changed.');
});

test('mocked old initialization reproduces auth/argument-error without contacting Firebase', async () => {
  const oldSource = pageScript.replace(
    /const auth = initializeAuth\(app, \{\n  persistence: inMemoryPersistence,\n  popupRedirectResolver: browserPopupRedirectResolver\n\}\);/,
    'const auth = initializeAuth(app, { persistence: inMemoryPersistence });'
  );
  assert.notEqual(oldSource, pageScript, 'control source must remove the resolver');
  const harness = runPageWithFirebaseMocks(oldSource);
  await harness.elements.get('#sign-in').listeners.click();
  assert.equal(harness.calls.authOptions.popupRedirectResolver, undefined);
  assert.match(harness.elements.get('#status').textContent, /Firebase Auth error \(auth\/argument-error\)/);
  assert.equal(harness.calls.reads, 0);
});

test('mocked popup requests account selection and keeps memory-only auth', async () => {
  const harness = runPageWithFirebaseMocks(pageScript);
  await harness.elements.get('#sign-in').listeners.click();
  assert.equal(harness.calls.providerParameters.prompt, 'select_account');
  assert.deepEqual(Object.keys(harness.calls.providerParameters), ['prompt']);
  assert.equal(harness.calls.authOptions.persistence, harness.inMemory);
  assert.equal(harness.calls.authOptions.popupRedirectResolver, harness.browserResolver);
  assert.equal(harness.calls.popupAuth.popupResolver, harness.browserResolver);
  assert.match(harness.elements.get('#status').textContent, /Signed in for this page only/);
  assert.equal(harness.calls.reads, 0);
});

test('rejected identities get distinct safe guidance and no document read', async () => {
  const cases = [
    [{ email: OWNER_EMAIL, emailVerified: true, providerData: [{ providerId: 'google.com' }] }, /selected account is the dashboard owner/],
    [{ email: 'private@example.test', emailVerified: false, providerData: [{ providerId: 'google.com' }] }, /account is not verified/],
    [{ email: 'private@example.test', emailVerified: true, providerData: [{ providerId: 'password' }] }, /not linked to Google/],
    [{ email: 'private@example.test', emailVerified: true }, /details are missing/],
    [{ email: 'private@example.test', emailVerified: true, providerData: [{}] }, /could not be confirmed/]
  ];
  for (const [identity, expectedMessage] of cases) {
    const harness = runPageWithFirebaseMocks(pageScript, identity);
    await harness.elements.get('#sign-in').listeners.click();
    const message = harness.elements.get('#status').textContent;
    assert.match(message, expectedMessage);
    assert.doesNotMatch(message, /private@example\.test|enochmuuo691@gmail\.com|ooh6ilmxWDPLsNHg5bNW8mkEyei2|token/i);
    assert.equal(harness.calls.signOuts, 1);
    assert.equal(harness.calls.reads, 0);
    assert.equal(harness.elements.get('#read-test').disabled, true);
  }
});

test('authorized mock session can attempt at most one synthetic read', async () => {
  const harness = runPageWithFirebaseMocks(pageScript);
  await harness.elements.get('#sign-in').listeners.click();
  await harness.elements.get('#read-test').listeners.click();
  assert.match(harness.elements.get('#status').textContent, /PASS · Firestore denied/);
  await harness.elements.get('#read-test').listeners.click();
  assert.equal(harness.calls.reads, 1);
  assert.match(harness.elements.get('#status').textContent, /Check blocked/);
});

test('sign-in catch passes only an error object to the safe diagnostic helper', () => {
  assert.ok(pageScript.includes('} catch (error) {'));
  assert.ok(pageScript.includes("status(safeSignInDiagnostic(error), 'error');"));
});

test('browser source remains pinned and read-only with one exact server read', () => {
  assert.equal(OWNER_UID, 'ooh6ilmxWDPLsNHg5bNW8mkEyei2');
  assert.equal(WRONG_USER_APP_NAME, 'cc-wrong-user-read-only-enoch-command-center-test-2');
  assert.match(pageScript, /validateTestFirebaseConfig\(firebaseConfig\)/);
  assert.match(pageScript, /initializeApp\(config, WRONG_USER_APP_NAME\)/);
  assert.match(pageScript, /initializeAuth\(app, \{\n  persistence: inMemoryPersistence,\n  popupRedirectResolver: browserPopupRedirectResolver\n\}\)/);
  assert.match(pageScript, /getDocFromServer\(doc\(db, 'users', OWNER_UID, 'dashboard', 'state'\)\)/);
  assert.match(pageScript, /readAttempted = true/);
  assert.doesNotMatch(pageScript, /\b(?:setDoc|addDoc|updateDoc|deleteDoc|runTransaction|writeBatch)\s*\(/);
  assert.match(pageScript, /provider\.setCustomParameters\(\{ prompt: 'select_account' \}\)/);
  assert.doesNotMatch(pageScript, /localStorage|sessionStorage|indexedDB|console\.(?:log|error|warn)|\.data\(\)/);
  assert.doesNotMatch(pageHtml, /OWNER_UID|enochmuuo691@gmail\.com|ooh6ilmxWDPLsNHg5bNW8mkEyei2/);
  assert.match(pageHtml, /may register it/i);
  assert.match(pageHtml, /account chooser/i);
  assert.match(pageHtml, /Add another account/i);
  assert.match(pageHtml, /wrong-user-read\.js\?v=20261205-account-chooser/);
  assert.match(pageScript, /wrong-user-read-safety\.mjs\?v=20261205-account-chooser/);
  assert.match(pageScript, /firebase-auth\.js\?v=20261205-account-chooser/);
});
