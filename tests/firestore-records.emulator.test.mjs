import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'firebase/firestore';

const rules = await readFile(new URL('../firestore-records.rules', import.meta.url), 'utf8');
const ownerEmailClaim = rules.match(/request\.auth\.token\.email == '([^']+)'/)?.[1];
assert.ok(ownerEmailClaim, 'record rules must pin the owner email claim');
const projectId = 'demo-enoch-record-rules';
assert.ok(projectId.startsWith('demo-'), 'tests must use a Firebase demo project only');
const ownerUid = 'synthetic-record-owner';
const otherUid = 'synthetic-record-other';
const legacyPath = `users/${ownerUid}/dashboard/state`;
const recordPath = (id = 'synthetic-task-1', category = 'tasks') =>
  `users/${ownerUid}/records/${category}/items/${id}`;
const liveRecord = (id = 'synthetic-task-1', category = 'tasks', revision = 1, payload = { title: 'synthetic task' }) => ({
  id,
  collection: category,
  revision,
  deleted: false,
  payload,
  updatedAt: serverTimestamp()
});
const tombstone = (id = 'synthetic-task-1', category = 'tasks', revision = 2) => ({
  id,
  collection: category,
  revision,
  deleted: true,
  deletedAt: serverTimestamp()
});

let env;
let ownerDb;
let otherDb;
let anonymousDb;

function makeContexts() {
  ownerDb = env.authenticatedContext(ownerUid, {
    email: ownerEmailClaim,
    email_verified: true
  }).firestore();
  otherDb = env.authenticatedContext(otherUid, {
    email: 'other@example.invalid',
    email_verified: true
  }).firestore();
  anonymousDb = env.unauthenticatedContext().firestore();
}

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  makeContexts();
});

after(async () => {
  await env?.cleanup();
});

async function reset() {
  await env.clearFirestore();
  makeContexts();
}

async function seed(path, value) {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), path), value);
  });
}

test('owner can create, read, list, and edit a live per-record document', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(setDoc(ref, liveRecord()));
  const created = await assertSucceeds(getDoc(ref));
  assert.equal(created.data().id, 'synthetic-task-1');
  assert.equal(created.data().revision, 1);
  assert.equal(created.data().deleted, false);

  const rows = await assertSucceeds(getDocs(query(
    collection(ownerDb, 'users', ownerUid, 'records', 'tasks', 'items')
  )));
  assert.equal(rows.size, 1);

  await assertSucceeds(updateDoc(ref, {
    ...liveRecord('synthetic-task-1', 'tasks', 2, { title: 'edited synthetic task' })
  }));
  const edited = (await getDoc(ref)).data();
  assert.equal(edited.revision, 2);
  assert.equal(edited.payload.title, 'edited synthetic task');
});

test('other users and anonymous clients cannot read or write owner records', async () => {
  await reset();
  await seed(recordPath(), {
    id: 'synthetic-task-1', collection: 'tasks', revision: 1,
    deleted: false, payload: { title: 'synthetic task' }, updatedAt: new Date()
  });
  for (const db of [otherDb, anonymousDb]) {
    const ref = doc(db, recordPath());
    await assertFails(getDoc(ref));
    await assertFails(setDoc(ref, liveRecord()));
    await assertFails(updateDoc(ref, { revision: 2 }));
    await assertFails(deleteDoc(ref));
  }
});

test('only the supported per-record collection names can be accessed or written', async () => {
  await reset();
  const unsupported = doc(ownerDb, recordPath('synthetic-x', 'not-a-collection'));
  await assertFails(getDoc(unsupported));
  await assertFails(setDoc(unsupported, liveRecord('synthetic-x', 'not-a-collection')));
  await assertFails(deleteDoc(unsupported));
});

test('legacy aggregate snapshot remains unreadable and unwritable', async () => {
  await reset();
  await seed(legacyPath, {
    revision: 1,
    data: { tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [], settings: {}, syncTombstones: [] }
  });
  const ref = doc(ownerDb, legacyPath);
  await assertFails(getDoc(ref));
  await assertFails(setDoc(ref, { revision: 2, data: {} }));
  await assertFails(updateDoc(ref, { revision: 2 }));
  await assertFails(deleteDoc(ref));
  await assertFails(getDocs(collection(ownerDb, 'users', ownerUid, 'dashboard')));
});

test('malformed live records are denied on create', async () => {
  const ref = doc(ownerDb, recordPath());
  const valid = liveRecord();
  const invalid = [
    { ...valid, id: 'different-id' },
    { ...valid, collection: 'jobs' },
    { ...valid, revision: 0 },
    { ...valid, revision: 1.5 },
    { ...valid, deleted: true },
    { ...valid, payload: [] },
    { ...valid, extra: 'not allowed' },
    { ...valid, updatedAt: new Date() }
  ];
  for (const candidate of invalid) {
    await reset();
    await assertFails(setDoc(ref, candidate));
  }
});

test('owner can create an initial revision-1 tombstone preserving local deletion history', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(setDoc(ref, tombstone('synthetic-task-1', 'tasks', 1)));

  const created = await assertSucceeds(getDoc(ref));
  assert.deepEqual(
    Object.keys(created.data()).sort(),
    ['collection', 'deleted', 'deletedAt', 'id', 'revision'].sort()
  );
  assert.equal(created.data().id, 'synthetic-task-1');
  assert.equal(created.data().collection, 'tasks');
  assert.equal(created.data().revision, 1);
  assert.equal(created.data().deleted, true);
  assert.equal('payload' in created.data(), false);
});

test('malformed initial tombstones and tombstone creation by unauthenticated or other users are denied', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  const valid = tombstone('synthetic-task-1', 'tasks', 1);
  const malformed = [
    { ...valid, id: 'different-id' },
    { ...valid, collection: 'jobs' },
    { ...valid, revision: 0 },
    { ...valid, revision: 2 },
    { ...valid, revision: 1.5 },
    { ...valid, deleted: false },
    { ...valid, deletedAt: new Date() },
    { id: 'synthetic-task-1', collection: 'tasks', revision: 1, deleted: true },
    { ...valid, payload: { shouldNotExist: true } },
    { ...valid, extra: 'not allowed' },
    { id: 'synthetic-task-1', collection: 'tasks', revision: 1, deleted: true }
  ];
  for (const candidate of malformed) {
    await reset();
    await assertFails(setDoc(ref, candidate));
  }

  await reset();
  await assertFails(setDoc(doc(anonymousDb, recordPath()), tombstone('synthetic-task-1', 'tasks', 1)));
  await assertFails(setDoc(doc(otherDb, recordPath()), tombstone('synthetic-task-1', 'tasks', 1)));
});

test('an initial tombstone cannot be replaced, edited, deleted, or resurrected', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(setDoc(ref, tombstone('synthetic-task-1', 'tasks', 1)));

  // setDoc on the existing ID is an update, not a second create.
  await assertFails(setDoc(ref, liveRecord('synthetic-task-1', 'tasks', 1)));
  await assertFails(setDoc(ref, liveRecord('synthetic-task-1', 'tasks', 2)));
  await assertFails(updateDoc(ref, tombstone('synthetic-task-1', 'tasks', 2)));
  await assertFails(updateDoc(ref, liveRecord('synthetic-task-1', 'tasks', 2)));
  await assertFails(updateDoc(ref, liveRecord('synthetic-task-1', 'tasks', 1, { title: 'stale edit' })));
  await assertFails(deleteDoc(ref));

  const stored = (await assertSucceeds(getDoc(ref))).data();
  assert.equal(stored.revision, 1);
  assert.equal(stored.deleted, true);
  assert.equal('payload' in stored, false);
});

test('a live record can be explicitly tombstoned, and a tombstone cannot be physically deleted or resurrected', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(setDoc(ref, liveRecord()));
  await assertFails(deleteDoc(ref));

  // A tombstone replaces the live shape; merge-style updates would preserve the payload.
  await assertSucceeds(setDoc(ref, tombstone()));
  const deleted = (await assertSucceeds(getDoc(ref))).data();
  assert.equal(deleted.id, 'synthetic-task-1');
  assert.equal(deleted.collection, 'tasks');
  assert.equal(deleted.revision, 2);
  assert.equal(deleted.deleted, true);
  assert.equal('payload' in deleted, false);

  await assertFails(updateDoc(ref, liveRecord('synthetic-task-1', 'tasks', 3)));
  await assertFails(deleteDoc(ref));
  await assertFails(setDoc(ref, liveRecord('synthetic-task-1', 'tasks', 1)));
});

test('malformed tombstones, non-monotonic revisions, and identity changes are denied', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(setDoc(ref, liveRecord()));

  const invalidTransitions = [
    { ...tombstone(), id: 'different-id' },
    { ...tombstone(), collection: 'jobs' },
    { ...tombstone(), revision: 1 },
    { ...tombstone(), revision: 3 },
    { ...tombstone(), deleted: false },
    { ...tombstone(), deletedAt: new Date() },
    { ...tombstone(), payload: { shouldNotRemain: true } },
    { ...tombstone(), extra: 'not allowed' },
    { id: 'synthetic-task-1', collection: 'tasks', revision: 2, deleted: true },
    { ...liveRecord('synthetic-task-1', 'tasks', 2), id: 'changed-id' },
    { ...liveRecord('synthetic-task-1', 'tasks', 2), collection: 'jobs' },
    { ...liveRecord('synthetic-task-1', 'tasks', 1), payload: { title: 'stale' } }
  ];
  for (const candidate of invalidTransitions) {
    await assertFails(updateDoc(ref, candidate));
  }
});

test('malformed existing live state fails closed instead of being repaired or converted', async () => {
  await reset();
  await seed(recordPath(), {
    id: 'synthetic-task-1', collection: 'tasks', revision: 1,
    deleted: false, payload: { title: 'synthetic task' }, extra: 'legacy malformed state', updatedAt: new Date()
  });
  const ref = doc(ownerDb, recordPath());
  await assertFails(updateDoc(ref, liveRecord('synthetic-task-1', 'tasks', 2)));
  await assertFails(updateDoc(ref, tombstone()));
});

test('simultaneous writes against the same revision allow only one winner', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(setDoc(ref, liveRecord()));
  const writeA = updateDoc(ref, liveRecord('synthetic-task-1', 'tasks', 2, { title: 'writer A' }));
  const writeB = updateDoc(ref, liveRecord('synthetic-task-1', 'tasks', 2, { title: 'writer B' }));
  const results = await Promise.allSettled([writeA, writeB]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const finalRecord = (await getDoc(ref)).data();
  assert.equal(finalRecord.revision, 2);
  assert.ok(['writer A', 'writer B'].includes(finalRecord.payload.title));
});
