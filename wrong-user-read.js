import { firebaseConfig } from './firebase-config.test.mjs';
import { TEST_PROJECT_ID, validateTestFirebaseConfig } from './test-project-guard.mjs';
import { OWNER_UID, WRONG_USER_APP_NAME, isEligibleAlternateUser, classifyReadOutcome } from './wrong-user-read-safety.mjs';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { initializeAuth, inMemoryPersistence, GoogleAuthProvider, signInWithPopup, signOut } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import { getFirestore, doc, getDocFromServer } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';

const config = validateTestFirebaseConfig(firebaseConfig);
const app = initializeApp(config, WRONG_USER_APP_NAME);
const auth = initializeAuth(app, { persistence: inMemoryPersistence });
const db = getFirestore(app);
const $ = selector => document.querySelector(selector);
let alternateUserReady = false;
let readAttempted = false;

function status(message, kind = 'neutral') {
  const el = $('#status');
  el.textContent = message;
  el.dataset.kind = kind;
}

// Expose only known Firebase Auth failure categories. Never render the raw error,
// its message, or any identity/provider details into the page.
function safeAuthErrorMessage(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  const messages = {
    'auth/popup-blocked': 'The browser blocked the sign-in pop-up.',
    'auth/popup-closed-by-user': 'The sign-in pop-up was closed before sign-in finished.',
    'auth/cancelled-popup-request': 'The sign-in pop-up request was cancelled.',
    'auth/network-request-failed': 'A network error interrupted sign-in.',
    'auth/unauthorized-domain': 'This page domain is not authorized for sign-in in the test project.',
    'auth/operation-not-allowed': 'Google sign-in is not enabled in the test project.',
    'auth/account-exists-with-different-credential': 'This account is registered with a different sign-in method.'
  };
  const description = messages[code];
  const safeCode = Object.hasOwn(messages, code) ? ` (${code})` : '';
  return `${description || 'Sign-in did not complete.'}${safeCode} No document was read; nothing was changed.`;
}

function updateControls() {
  $('#read-test').disabled = !alternateUserReady || readAttempted;
  $('#sign-in').disabled = alternateUserReady || readAttempted;
  $('#sign-out').classList.toggle('hidden', !auth.currentUser);
}

$('#sign-in').addEventListener('click', async () => {
  $('#sign-in').disabled = true;
  status('Opening Google sign-in…');
  try {
    const result = await signInWithPopup(auth, new GoogleAuthProvider());
    if (!isEligibleAlternateUser(result.user)) {
      await signOut(auth);
      alternateUserReady = false;
      updateControls();
      status('Blocked: use a verified Google account other than the owner account. No document was read.', 'error');
      return;
    }
    alternateUserReady = true;
    updateControls();
    status('Signed in for this page only. No document has been read yet.');
  } catch (error) {
    alternateUserReady = false;
    updateControls();
    status(safeAuthErrorMessage(error), 'error');
  }
});

$('#sign-out').addEventListener('click', async () => {
  try {
    await signOut(auth);
    alternateUserReady = false;
    updateControls();
    status('Signed out of this page’s temporary session. No data was changed.');
  } catch {
    status('Could not end this page’s temporary session. Close this tab to discard its in-memory sign-in.', 'error');
  }
});

$('#read-test').addEventListener('click', async () => {
  if (!alternateUserReady || readAttempted || !isEligibleAlternateUser(auth.currentUser)) {
    alternateUserReady = false;
    updateControls();
    status('Check blocked. Sign in with a verified alternate account first.', 'error');
    return;
  }
  readAttempted = true;
  updateControls();
  status('Making the one server-only read…');
  try {
    const snapshot = await getDocFromServer(doc(db, 'users', OWNER_UID, 'dashboard', 'state'));
    const outcome = classifyReadOutcome(snapshot, null);
    if (outcome === 'FAIL') status('FAIL · the alternate account unexpectedly read the protected document. Its contents were not displayed.', 'error');
    else status('INCONCLUSIVE · the read returned no usable result. No contents were displayed.', 'warn');
  } catch (error) {
    const outcome = classifyReadOutcome(null, error);
    if (outcome === 'PASS') status('PASS · Firestore denied the alternate account access, as expected. No contents were displayed.', 'ok');
    else status('INCONCLUSIVE · the read failed for a reason other than a confirmed permission denial. No contents were displayed.', 'warn');
  }
});

// The test project is pinned before any auth or Firestore client is created.
if (config.projectId !== TEST_PROJECT_ID) {
  $('#sign-in').disabled = true;
  status('Blocked by the test-project guard. Nothing was read or changed.', 'error');
} else {
  updateControls();
}
