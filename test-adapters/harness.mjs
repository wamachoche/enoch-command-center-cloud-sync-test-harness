import { createLocalStoreGuard, parseStoredData } from './candidate/local-store.mjs';
import { DEFAULTS } from './candidate/sync-core.mjs';
import { getApp, getAuth, getFirestore, doc, getDoc } from './firebase-sdk.bundle.mjs';

const KEY = 'enoch-cc-data';
const synthetic = { ...structuredClone(DEFAULTS), tasks: [{ id: 'synthetic-e2e-001', title: 'Synthetic seed task' }] };
if (localStorage.getItem(KEY) === null) localStorage.setItem(KEY, JSON.stringify(synthetic));
const guard = createLocalStoreGuard({ storage: localStorage, key: KEY, locks: navigator.locks, onBlocked: () => {} });
function current() { return parseStoredData(localStorage.getItem(KEY), DEFAULTS).data; }
function render() { document.querySelector('#local-json').textContent = JSON.stringify(current()); }

window.commandCenterData = {
  get: current,
  isBlocked: () => Boolean(guard.blocked),
  captureLocalVersion: () => guard.capture(),
  withLocalGuard: (version, fn) => guard.withExclusive(version, api => fn({
    assertUnchanged: api.assertUnchanged,
    replace: data => { api.write(data); render(); }
  }))
};
window.__testAuthInfo = () => {
  const user = getAuth(getApp()).currentUser;
  return user ? {
    uid: user.uid,
    email: user.email,
    emailVerified: user.emailVerified,
    providerId: user.providerData?.[0]?.providerId || null
  } : null;
};
window.__testReadCloud = async () => {
  const app = getApp();
  const user = getAuth(app).currentUser;
  if (!user) throw new Error('No authenticated emulator user.');
  const snapshot = await getDoc(doc(getFirestore(app), 'users', user.uid, 'dashboard', 'state'));
  return snapshot.exists() ? snapshot.data() : null;
};
await import('./candidate/cloud-sync.js');
render();
document.querySelector('#edit-local').addEventListener('click', async () => {
  const data = current();
  data.tasks[0].title += ' | local edit';
  await guard.save(data);
  render();
  window.commandCenterCloudChanged(data);
});
