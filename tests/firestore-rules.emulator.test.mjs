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
const baseState = () => ({
  revision: 1,
  data: {
    tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [],
    settings: {}, syncTombstones: []
  }
});
let env;
let ownerDb;
let ownerDbSecond;
let otherDb;
let anonymousDb;

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  ownerDb = env.authenticatedContext(ownerUid, { email: ownerEmailClaim, email_verified: true }).firestore();
  ownerDbSecond = env.authenticatedContext(ownerUid, { email: ownerEmailClaim, email_verified: true }).firestore();
  otherDb = env.authenticatedContext('synthetic-alternate', { email: 'alternate@example.invalid', email_verified: true }).firestore();
  anonymousDb = env.unauthenticatedContext().firestore();
});

after(async () => { await env?.cleanup(); });

async function reset() { await env.clearFirestore(); }
async function seed(value = baseState()) {
  await env.withSecurityRulesDisabled(async (context) => {
    await setDoc(doc(context.firestore(), ownerPath), value);
  });
}

test('owner can create, get, and advance the synthetic dashboard revision by exactly one', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  await assertSucceeds(setDoc(ref, baseState()));
  const result = await assertSucceeds(getDoc(ref));
  assert.equal(result.data().revision, 1);
  await assertFails(updateDoc(ref, { revision: 1 }));
  await assertFails(updateDoc(ref, { revision: 3 }));
  await assertSucceeds(updateDoc(ref, { revision: 2, updatedAt: 2 }));
  assert.equal((await getDoc(ref)).data().revision, 2);
  await assertFails(updateDoc(ref, { revision: 4 }));
});

test('alternate user and anonymous clients cannot read or write the owner document', async () => {
  await reset();
  await seed();
  for (const db of [otherDb, anonymousDb]) {
    const ref = doc(db, ...ownerPath.split('/'));
    await assertFails(getDoc(ref));
    await assertFails(setDoc(ref, baseState()));
    await assertFails(updateDoc(ref, { revision: 2 }));
  }
});

test('listing dashboard documents and deleting the state document are denied', async () => {
  await reset();
  await seed();
  const userDocument = doc(ownerDb, 'users', ownerUid);
  const dashboardCollection = collection(userDocument, 'dashboard');
  await assertFails(getDocs(dashboardCollection));
  await assertFails(deleteDoc(doc(ownerDb, ownerPath)));
});

test('invalid top-level and nested snapshot shapes are rejected', async () => {
  const malformed = [
    { ...baseState(), extra: 'synthetic' },
    { ...baseState(), revision: 0 },
    { ...baseState(), revision: 1.5 },
    { ...baseState(), data: { ...baseState().data, tasks: 'not-a-list' } },
    { ...baseState(), data: Object.fromEntries(Object.entries(baseState().data).filter(([key]) => key !== 'jobs')) },
    { ...baseState(), data: { ...baseState().data, settings: [] } },
    { ...baseState(), data: { ...baseState().data, syncTombstones: {} } }
  ];
  for (let i = 0; i < malformed.length; i++) {
    await reset();
    await assertFails(setDoc(doc(ownerDb, ownerPath), malformed[i]), `malformed shape ${i} should be denied`);
  }
});

test('valid tombstones may be added but existing deletion history cannot be removed', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  const tombstone = { collection: 'tasks', id: 'synthetic-deleted-task' };
  await assertSucceeds(setDoc(ref, { ...baseState(), data: { ...baseState().data, syncTombstones: [tombstone] } }));
  await assertSucceeds(updateDoc(ref, {
    revision: 2,
    data: { ...baseState().data, syncTombstones: [tombstone, { collection: 'jobs', id: 'synthetic-deleted-job' }] }
  }));
  await assertFails(updateDoc(ref, { revision: 3, data: { ...baseState().data, syncTombstones: [] } }));
});

test('two independent owner clients racing from one revision cannot both overwrite cloud state', async () => {
  await reset();
  const initialData = { ...baseState().data, tasks: [{ id: 'synthetic-shared', title: 'Initial' }] };
  await seed({ revision: 1, data: initialData });
  const refA = doc(ownerDb, ownerPath);
  const refB = doc(ownerDbSecond, ownerPath);
  const [snapshotA, snapshotB] = await Promise.all([getDoc(refA), getDoc(refB)]);
  assert.equal(snapshotA.data().revision, 1);
  assert.equal(snapshotB.data().revision, 1);

  const write = (ref, title) => updateDoc(ref, {
    revision: 2,
    data: { ...initialData, tasks: [{ id: 'synthetic-shared', title }] },
    updatedAt: Date.now()
  });
  const results = await Promise.allSettled([write(refA, 'Client A'), write(refB, 'Client B')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const finalState = (await getDoc(refA)).data();
  assert.equal(finalState.revision, 2);
  assert.ok(['Client A', 'Client B'].includes(finalState.data.tasks[0].title));
});

test('a stale second client cannot restore a deleted synthetic row; a current recovery write preserves its tombstone', async () => {
  await reset();
  const deletedTask = { id: 'synthetic-to-delete', title: 'Synthetic old row' };
  const survivor = { id: 'synthetic-survivor', title: 'Synthetic survivor' };
  const initialData = { ...baseState().data, tasks: [deletedTask, survivor] };
  await seed({ revision: 1, data: initialData });
  const refA = doc(ownerDb, ownerPath);
  const refB = doc(ownerDbSecond, ownerPath);
  const [beforeDelete, staleBackup] = await Promise.all([getDoc(refA), getDoc(refB)]);
  assert.equal(beforeDelete.data().revision, 1);
  assert.equal(staleBackup.data().revision, 1);

  const tombstone = { collection: 'tasks', id: deletedTask.id };
  const afterDelete = {
    ...initialData,
    tasks: [survivor],
    syncTombstones: [tombstone]
  };
  await assertSucceeds(updateDoc(refA, { revision: 2, data: afterDelete }));

  // Simulate a disconnected device trying to upload its old backup at the stale base revision.
  await assertFails(updateDoc(refB, { revision: 2, data: staleBackup.data().data }));
  const current = (await getDoc(refB)).data();
  assert.equal(current.revision, 2);
  assert.deepEqual(current.data.syncTombstones, [tombstone]);
  assert.deepEqual(current.data.tasks, [survivor]);

  // Recovery from the current base may add a new synthetic row, but must carry deletion history forward.
  const recoveredData = {
    ...current.data,
    tasks: [survivor, { id: 'synthetic-restored-safe', title: 'Recovered non-deleted row' }],
    syncTombstones: [tombstone]
  };
  await assertSucceeds(updateDoc(refB, { revision: 3, data: recoveredData }));
  const recovered = (await getDoc(refA)).data();
  assert.equal(recovered.revision, 3);
  assert.deepEqual(recovered.data.syncTombstones, [tombstone]);
  assert.deepEqual(recovered.data.tasks.map(task => task.id), ['synthetic-survivor', 'synthetic-restored-safe']);
});
