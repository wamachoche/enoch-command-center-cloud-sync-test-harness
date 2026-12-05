import { firebaseConfig } from './firebase-config.test.mjs';
import { TEST_PROJECT_ID, validateTestFirebaseConfig } from './test-project-guard.mjs';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { getFirestore, doc, getDoc, runTransaction, serverTimestamp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const OWNER_EMAIL = 'enochmuuo691@gmail.com';
const config = validateTestFirebaseConfig(firebaseConfig);
const app = initializeApp(config, `cc-${TEST_PROJECT_ID}`);
const auth = getAuth(app);
const db = getFirestore(app);
const $ = selector => document.querySelector(selector);
let stateRef = null;
let syntheticData = null;
let fixtureReady = false;

function status(message, kind = 'neutral') {
  const el = $('#status');
  el.textContent = message;
  el.dataset.kind = kind;
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
function isHarnessData(value) {
  return JSON.stringify(canonical(value)) === JSON.stringify(canonical(syntheticData));
}
function setSignedIn(user) {
  $('#sign-in').classList.toggle('hidden', Boolean(user));
  $('#sign-out').classList.toggle('hidden', !user);
  $('#run-test').disabled = !user || !fixtureReady;
  $('#refresh').disabled = !user;
  $('#identity').textContent = user ? `Signed in as ${user.email}` : 'Not signed in';
}
async function inspectCloud() {
  if (!stateRef) return;
  status('Checking the isolated test document…');
  try {
    const snap = await getDoc(stateRef);
    if (!snap.exists()) { status('No test document yet. Nothing has been written.', 'ok'); return; }
    const row = snap.data();
    if (!isHarnessData(row.data)) { status('A non-harness cloud document exists. Read-only: no test write will be allowed.', 'warn'); return; }
    status(`Synthetic test document found · revision ${row.revision}.`, 'ok');
  } catch (error) { status(`Read failed: ${error.message}`, 'error'); }
}
$('#sign-in').addEventListener('click', async () => {
  try {
    const result = await signInWithPopup(auth, new GoogleAuthProvider());
    if (result.user.email?.toLowerCase() !== OWNER_EMAIL || !result.user.emailVerified) {
      await signOut(auth);
      status(`Access is limited to the verified owner account (${OWNER_EMAIL}).`, 'error');
    }
  } catch (error) { status(`Sign-in failed: ${error.message}`, 'error'); }
});
$('#sign-out').addEventListener('click', () => signOut(auth));
$('#refresh').addEventListener('click', inspectCloud);
$('#run-test').addEventListener('click', async () => {
  if (!stateRef || !syntheticData) return;
  const approved = confirm(`Write one fixed synthetic test document to Firebase project ${TEST_PROJECT_ID}? No dashboard entries or browser storage are used.`);
  if (!approved) return;
  $('#run-test').disabled = true;
  status('Writing only the synthetic test record…');
  try {
    const revision = await runTransaction(db, async transaction => {
      const snap = await transaction.get(stateRef);
      let nextRevision = 1;
      if (snap.exists()) {
        const current = snap.data();
        if (!isHarnessData(current.data)) throw new Error('Refusing to overwrite: the existing document is not exactly the synthetic harness fixture.');
        if (!Number.isSafeInteger(current.revision) || current.revision < 1) throw new Error('Refusing malformed revision.');
        nextRevision = current.revision + 1;
      }
      transaction.set(stateRef, { revision: nextRevision, data: syntheticData, updatedAt: serverTimestamp() });
      return nextRevision;
    });
    const verify = await getDoc(stateRef);
    if (!verify.exists() || verify.data().revision !== revision || !isHarnessData(verify.data().data)) throw new Error('Read-back check did not match the synthetic write.');
    status(`PASS · synthetic write and read-back verified at revision ${revision}.`, 'ok');
  } catch (error) { status(`Test stopped safely: ${error.message}`, 'error'); }
  finally { $('#run-test').disabled = !auth.currentUser; }
});

try {
  const response = await fetch('./test-data.synthetic.json', { cache: 'no-store' });
  if (!response.ok) throw new Error(`Synthetic fixture unavailable (${response.status}).`);
  syntheticData = await response.json();
  const fixture = syntheticData.tasks;
  if (!Array.isArray(fixture) || fixture.length !== 1 || fixture[0]?.id !== 'synthetic-firebase-e2e-task-001' || fixture[0]?.title !== 'Synthetic Firebase sync check') {
    throw new Error('Synthetic fixture failed validation.');
  }
  fixtureReady = true;
  if (auth.currentUser) setSignedIn(auth.currentUser);
} catch (error) { status(`Startup blocked: ${error.message}`, 'error'); }

onAuthStateChanged(auth, async user => {
  if (user && (user.email?.toLowerCase() !== OWNER_EMAIL || !user.emailVerified)) {
    await signOut(auth);
    stateRef = null; setSignedIn(null);
    status(`Access is limited to the verified owner account (${OWNER_EMAIL}).`, 'error');
    return;
  }
  setSignedIn(user || null);
  stateRef = user ? doc(db, 'users', user.uid, 'dashboard', 'state') : null;
  if (user) await inspectCloud();
  else status('Ready · local storage is not used; no cloud data has been changed.');
});
