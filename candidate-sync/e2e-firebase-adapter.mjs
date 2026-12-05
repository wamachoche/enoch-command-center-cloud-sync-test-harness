// Test-only Firebase-shaped adapter. All state stays in the localhost Node test server; no Firebase host, SDK, credential, or project is contacted.
const API = '/__test__/';
async function request(path, options = {}) {
  const r = await fetch(API + path, { ...options, headers: { 'content-type':'application/json', ...(options.headers||{}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(body.error || `adapter HTTP ${r.status}`); e.code = body.code || 'unavailable'; throw e; }
  return body;
}
function snap(row) { return { exists: () => Boolean(row), data: () => row && structuredClone(row) }; }
export function initializeApp(config) { if (config.projectId !== 'enoch-command-center-test-2') throw new Error('test project guard'); return { config }; }
export function getAuth(app) { return { app, currentUser: null, listeners: new Set() }; }
export class GoogleAuthProvider {}
function notify(auth) { for (const fn of auth.listeners) queueMicrotask(() => fn(auth.currentUser)); }
export function onAuthStateChanged(auth, fn) { auth.listeners.add(fn); queueMicrotask(() => fn(auth.currentUser)); return () => auth.listeners.delete(fn); }
export async function signInWithPopup(auth) { auth.currentUser = { uid:'synthetic-user-001', email:'test-owner@example.invalid' }; notify(auth); return { user: auth.currentUser }; }
export async function signOut(auth) { auth.currentUser = null; notify(auth); }
export function getFirestore(app) { return { app }; }
export function doc(db, ...parts) { return { path: parts.join('/') }; }
export async function getDoc(ref) { const r = await request(`doc?path=${encodeURIComponent(ref.path)}`); return snap(r.row); }
export async function runTransaction(db, callback) {
  let pending = null;
  const tx = { get: async ref => (await getDoc(ref)), set: (ref, value) => { pending = { path:ref.path, value }; } };
  const result = await callback(tx);
  if (!pending) throw new Error('Transaction produced no write.');
  await request('commit', { method:'POST', body:JSON.stringify(pending) });
  return result;
}
export function serverTimestamp() { return 'SYNTHETIC_SERVER_TIME'; }
export function onSnapshot(ref, next, error) {
  let stopped = false, last = Symbol('initial');
  const poll = async () => { if (stopped) return; try { const row = (await getDoc(ref)); const marker = JSON.stringify(row.exists() ? row.data() : null); if (marker !== last) { last = marker; next(row); } } catch (e) { error?.(e); } };
  poll(); const timer = setInterval(poll, 80); return () => { stopped = true; clearInterval(timer); };
}
