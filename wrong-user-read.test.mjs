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
