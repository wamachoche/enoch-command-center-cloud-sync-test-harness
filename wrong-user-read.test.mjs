import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { OWNER_UID, WRONG_USER_APP_NAME, isEligibleAlternateUser, classifyReadOutcome } from './wrong-user-read-safety.mjs';

const pageScript = await readFile(new URL('./wrong-user-read.js', import.meta.url), 'utf8');
const pageHtml = await readFile(new URL('./wrong-user-read.html', import.meta.url), 'utf8');

test('owner and unverified identities cannot run the test', () => {
  assert.equal(isEligibleAlternateUser({ email: 'EnochMuuo691@gmail.com', emailVerified: true }), false);
  assert.equal(isEligibleAlternateUser({ email: 'alt@example.com', emailVerified: false }), false);
  assert.equal(isEligibleAlternateUser({ email: 'alt@example.com', emailVerified: true }), true);
  assert.equal(isEligibleAlternateUser(null), false);
});

test('only an explicit Firestore permission denial is PASS', () => {
  assert.equal(classifyReadOutcome(null, { code: 'permission-denied' }), 'PASS');
  assert.equal(classifyReadOutcome(null, { code: 'unavailable' }), 'INCONCLUSIVE');
  assert.equal(classifyReadOutcome({}, null), 'FAIL');
  assert.equal(classifyReadOutcome(null, null), 'INCONCLUSIVE');
});

// The page imports browser-only Firebase modules, so evaluate only this pure helper
// from its source to test diagnostic whitelisting without auth or network access.
const helperStart = pageScript.indexOf('function safeAuthErrorMessage(error) {');
const helperEnd = pageScript.indexOf('\n}\n\nfunction updateControls()', helperStart);
const safeAuthErrorSource = helperStart >= 0 && helperEnd >= 0 ? pageScript.slice(helperStart, helperEnd + 2) : '';
assert.ok(safeAuthErrorSource, 'safeAuthErrorMessage helper is present');
const safeAuthErrorMessage = new Function(`${safeAuthErrorSource}; return safeAuthErrorMessage;`)();

test('sign-in diagnostics show only whitelisted safe categories', () => {
  const cases = [
    ['auth/popup-blocked', 'The browser blocked the sign-in pop-up.'],
    ['auth/popup-closed-by-user', 'The sign-in pop-up was closed before sign-in finished.'],
    ['auth/cancelled-popup-request', 'The sign-in pop-up request was cancelled.'],
    ['auth/network-request-failed', 'A network error interrupted sign-in.'],
    ['auth/unauthorized-domain', 'This page domain is not authorized for sign-in in the test project.'],
    ['auth/operation-not-allowed', 'Google sign-in is not enabled in the test project.'],
    ['auth/account-exists-with-different-credential', 'This account is registered with a different sign-in method.']
  ];
  for (const [code, description] of cases) {
    const message = safeAuthErrorMessage({ code, message: 'PRIVATE RAW ERROR', email: 'private@example.com' });
    assert.ok(message.startsWith(`${description} (${code})`));
    assert.ok(message.endsWith('No document was read; nothing was changed.'));
    assert.equal(message.includes('PRIVATE RAW ERROR'), false);
    assert.equal(message.includes('private@example.com'), false);
  }
  const generic = safeAuthErrorMessage({ code: 'auth/unknown', message: 'SECRET DETAIL', email: 'private@example.com' });
  assert.equal(generic, 'Sign-in did not complete. No document was read; nothing was changed.');
  assert.equal(generic.includes('auth/unknown'), false);
  assert.equal(generic.includes('SECRET DETAIL'), false);
  assert.equal(generic.includes('private@example.com'), false);
  assert.equal(safeAuthErrorMessage({ message: 'SECRET DETAIL' }), 'Sign-in did not complete. No document was read; nothing was changed.');
});

test('sign-in catch passes only an error object to safe diagnostic mapping', () => {
  assert.ok(pageScript.includes('} catch (error) {'));
  assert.ok(pageScript.includes("status(safeAuthErrorMessage(error), 'error');"));
});

test('browser source is pinned and read-only with one exact server read', () => {
  assert.equal(OWNER_UID, 'ooh6ilmxWDPLsNHg5bNW8mkEyei2');
  assert.equal(WRONG_USER_APP_NAME, 'cc-wrong-user-read-only-enoch-command-center-test-2');
  assert.match(pageScript, /validateTestFirebaseConfig\(firebaseConfig\)/);
  assert.match(pageScript, /initializeApp\(config, WRONG_USER_APP_NAME\)/);
  assert.match(pageScript, /initializeAuth\(app, \{ persistence: inMemoryPersistence \}\)/);
  assert.match(pageScript, /getDocFromServer\(doc\(db, 'users', OWNER_UID, 'dashboard', 'state'\)\)/);
  assert.match(pageScript, /readAttempted = true/);
  assert.doesNotMatch(pageScript, /\b(?:setDoc|addDoc|updateDoc|deleteDoc|runTransaction|writeBatch)\s*\(/);
  assert.doesNotMatch(pageScript, /localStorage|sessionStorage|indexedDB|console\.(?:log|error|warn)|\.data\(\)/);
  assert.doesNotMatch(pageHtml, /OWNER_UID|enochmuuo691@gmail\.com|ooh6ilmxWDPLsNHg5bNW8mkEyei2/);
  assert.match(pageHtml, /may register it/i);
});
