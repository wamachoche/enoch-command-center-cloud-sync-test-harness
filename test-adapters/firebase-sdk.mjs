// Test-only SDK injection. These are the real Firebase Web SDK exports; the only
// substitution is routing both SDK services to local emulators.
import * as appSdk from 'firebase/app';
import * as authSdk from 'firebase/auth';
import * as firestoreSdk from 'firebase/firestore';

const TEST_PROJECT_ID = 'enoch-command-center-test-2';
const authConnections = new WeakSet();
const firestoreConnections = new WeakSet();
export const initializeApp = appSdk.initializeApp;
export const getApp = appSdk.getApp;
export const GoogleAuthProvider = authSdk.GoogleAuthProvider;
export const onAuthStateChanged = authSdk.onAuthStateChanged;
export const signOut = authSdk.signOut;
export const doc = firestoreSdk.doc;
export const getDoc = firestoreSdk.getDoc;
export const runTransaction = firestoreSdk.runTransaction;
export const serverTimestamp = firestoreSdk.serverTimestamp;
export function onSnapshot(ref, options, next, error) {
  return firestoreSdk.onSnapshot(ref, options, snap => {
    console.log('E2E_SNAPSHOT ' + JSON.stringify({exists:snap.exists(), fromCache:snap.metadata.fromCache, pending:snap.metadata.hasPendingWrites, revision:snap.exists() ? snap.data().revision : null}));
    next(snap);
  }, error);
}

function assertTestProject(app) {
  if (app.options.projectId !== TEST_PROJECT_ID) {
    throw new Error(`Firebase test adapter refused non-test project: ${app.options.projectId || '(missing)'}`);
  }
}

export function getAuth(app) {
  assertTestProject(app);
  const auth = authSdk.getAuth(app);
  if (!authConnections.has(auth)) {
    authSdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    authConnections.add(auth);
  }
  return auth;
}

// The candidate still calls its normal signInWithPopup entry point. In this
// isolated adapter only, replace the external popup with the SDK's supported
// mock Google ID-token flow, which the Auth Emulator accepts without contacting
// Google or any production auth endpoint.
export async function signInWithPopup(auth) {
  if (!authConnections.has(auth)) throw new Error('Refusing sign-in without the local Auth Emulator guard.');
  const mockGoogleIdToken = JSON.stringify({
    sub: 'synthetic-google-account-001',
    email: 'enochmuuo691@gmail.com',
    email_verified: true,
    name: 'Synthetic E2E Owner'
  });
  const credential = authSdk.GoogleAuthProvider.credential(mockGoogleIdToken);
  return authSdk.signInWithCredential(auth, credential);
}

export function getFirestore(app) {
  assertTestProject(app);
  const db = firestoreSdk.getFirestore(app);
  if (!firestoreConnections.has(db)) {
    firestoreSdk.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    firestoreConnections.add(db);
  }
  return db;
}
