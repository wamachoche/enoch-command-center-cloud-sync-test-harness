import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from 'firebase/firestore';

const rules = await readFile(new URL('../firestore.rules', import.meta.url), 'utf8');
const ownerEmailClaim = rules.match(/request\.auth\.token\.email == '([^']+)'/)?.[1];
assert.ok(ownerEmailClaim, 'rules must explicitly pin the owner email claim');
const projectId = 'demo-enoch-sync-rules';
assert.ok(projectId.startsWith('demo-'), 'tests must only use a Firebase demo project');
const ownerUid = 'synthetic-owner';
const ownerPath = `users/${ownerUid}/dashboard/state`;
const rowCollections = ['tasks', 'jobs', 'projects', 'portfolio', 'trades', 'money', 'activity'];
const baseState = () => ({ revision: 1, data: { tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [], settings: {}, syncTombstones: [] } });
let env; let ownerDb; let otherDb; let anonymousDb;
function createClientContexts() {
  ownerDb = env.authenticatedContext(ownerUid, { email: ownerEmailClaim, email_verified: true }).firestore();
  otherDb = env.authenticatedContext('synthetic-alternate', { email: 'alternate@example.invalid', email_verified: true }).firestore();
  anonymousDb = env.unauthenticatedContext().firestore();
}
before(async () => { env = await initializeTestEnvironment({ projectId, firestore: { rules } }); createClientContexts(); });
after(async () => { await env?.cleanup(); });
async function reset() { await env.clearFirestore(); createClientContexts(); }
async function seed(value = baseState()) { await env.withSecurityRulesDisabled(async ({ firestore }) => { await setDoc(doc(firestore, ownerPath), value); }); }
test('owner can create, read, and advance revision exactly once', async () => {
  await reset(); const ref = doc(ownerDb, ownerPath);
  await assertSucceeds(setDoc(ref, baseState()));
  assert.equal((await assertSucceeds(getDoc(ref))).data().revision, 1);
  await assertFails(updateDoc(ref, { revision: 1 }));
  await assertFails(updateDoc(ref, { revision: 3 }));
  await assertSucceeds(updateDoc(ref, { revision: 2, updatedAt: 2 }));
});
test('other users and anonymous clients cannot read or write; list and document delete fail', async () => {
  await reset(); await seed();
  for (const db of [otherDb, anonymousDb]) { const ref = doc(db, ownerPath); await assertFails(getDoc(ref)); await assertFails(setDoc(ref, baseState())); await assertFails(updateDoc(ref, { revision: 2 })); }
  await assertFails(getDocs(collection(doc(ownerDb, 'users', ownerUid), 'dashboard')));
  await assertFails(deleteDoc(doc(ownerDb, ownerPath)));
});
test('malformed state and malformed or non-empty tombstones are rejected on create', async () => {
  const badTombstones = [[{ collection: 'tasks', id: 'x' }], [{ collection: 'bogus', id: 'x' }], [{ collection: 'tasks', id: '' }], [{ collection: 'tasks' }], [{ collection: 'tasks', id: 'x', extra: true }], [null], ['bad']];
  const bad = [{ ...baseState(), extra: true }, { ...baseState(), revision: 0 }, { ...baseState(), revision: 1.5 }, { ...baseState(), data: { ...baseState().data, tasks: 'bad' } }, { ...baseState(), data: { ...baseState().data, settings: [] } }, { ...baseState(), data: { ...baseState().data, syncTombstones: {} } }, ...badTombstones.map(syncTombstones => ({ ...baseState(), data: { ...baseState().data, syncTombstones } }))];
  for (const state of bad) { await reset(); await assertFails(setDoc(doc(ownerDb, ownerPath), state)); }
});
test('unsafe removals and replacements fail in every row collection; appends remain allowed', async () => {
  for (const name of rowCollections) {
    await reset(); const ref = doc(ownerDb, ownerPath); const old = { id: `synthetic-${name}-old`, label: 'old' };
    const prior = baseState(); prior.data[name] = [old]; await seed(prior);
    const removed = baseState(); await assertFails(updateDoc(ref, { revision: 2, data: removed.data }), `${name} removal without tombstone must fail`);
    const replacement = baseState(); replacement.data[name] = [{ id: 'replacement' }]; await assertFails(updateDoc(ref, { revision: 2, data: replacement.data }), `${name} replacement must fail`);
    const appended = baseState(); appended.data[name] = [old, { id: 'new' }]; await assertSucceeds(updateDoc(ref, { revision: 2, data: appended.data }));
  }
});
test('updates cannot add valid tombstones or proceed with malformed old tombstones', async () => {
  await reset(); const ref = doc(ownerDb, ownerPath); await assertSucceeds(setDoc(ref, baseState()));
  await assertFails(updateDoc(ref, { revision: 2, data: { ...baseState().data, syncTombstones: [{ collection: 'tasks', id: 'deleted' }] } }));
  await reset(); const malformed = baseState(); malformed.data.syncTombstones = [{ collection: 'bogus', id: '' }]; await seed(malformed);
  await assertFails(updateDoc(ref, { revision: 2, updatedAt: 2 }));
});
