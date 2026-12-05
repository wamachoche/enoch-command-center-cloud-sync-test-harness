import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { OWNER_UID, WRONG_USER_APP_NAME, isEligibleAlternateUser, classifyReadOutcome, safeSignInDiagnostic } from './wrong-user-read-safety.mjs';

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

test('sign-in catch passes only an error object to the safe diagnostic helper', () => {
  assert.ok(pageScript.includes('} catch (error) {'));
  assert.ok(pageScript.includes("status(safeSignInDiagnostic(error), 'error');"));
});

test('browser source remains pinned and read-only with one exact server read', () => {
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
  assert.match(pageHtml, /wrong-user-read\.js\?v=20261205-diagnostics/);
  assert.match(pageScript, /wrong-user-read-safety\.mjs\?v=20261205-diagnostics/);
});
