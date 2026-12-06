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
  updateDoc,
  writeBatch
} from 'firebase/firestore';

const rules = await readFile(new URL('../firestore-records.rules', import.meta.url), 'utf8');
const ownerEmailClaim = rules.match(/request\.auth\.token\.email == '([^']+)'/)?.[1];
assert.ok(ownerEmailClaim, 'record rules must pin the owner email claim');
const projectId = 'demo-enoch-record-rules';
assert.ok(projectId.startsWith('demo-'), 'tests must use a Firebase demo project only');
const ownerUid = 'synthetic-record-owner';
const otherUid = 'synthetic-record-other';
const legacyPath = `users/${ownerUid}/dashboard/state`;
const guardPath = `users/${ownerUid}/recordScopes/records`;
const recordPath = (id = 'synthetic-task-1', category = 'tasks', uid = ownerUid) =>
  `users/${uid}/records/${category}/items/${id}`;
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
const scopeGuard = revision => ({ revision, updatedAt: serverTimestamp() });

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

// The executable client contract: every record mutation is in the same batch
// as the one per-user guard bootstrap/bump. One batch can include many rows,
// but advances the scope revision only once.
async function commitScope(revision, writes, { bootstrap = false, db = ownerDb } = {}) {
  const batch = writeBatch(db);
  const guardRef = doc(db, guardPath);
  if (bootstrap) batch.set(guardRef, scopeGuard(revision));
  else batch.update(guardRef, scopeGuard(revision));
  for (const { path, data } of writes) batch.set(doc(db, path), data);
  return batch.commit();
}

async function seedLiveRecord(path = recordPath(), record = liveRecord()) {
  await seed(path, {
    id: record.id,
    collection: record.collection,
    revision: record.revision,
    deleted: false,
    payload: record.payload,
    updatedAt: new Date()
  });
}

async function seedGuard(revision = 1) {
  await seed(guardPath, { revision, updatedAt: new Date() });
}

test('owner can read a complete scope and atomically create/edit records while bumping the guard once', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(commitScope(1, [
    { path: recordPath(), data: liveRecord() },
    { path: recordPath('synthetic-task-2'), data: liveRecord('synthetic-task-2') }
  ], { bootstrap: true }));

  const created = await assertSucceeds(getDoc(ref));
  assert.equal(created.data().id, 'synthetic-task-1');
  assert.equal(created.data().revision, 1);
  assert.equal(created.data().deleted, false);
  assert.equal((await getDoc(doc(ownerDb, guardPath))).data().revision, 1);

  const rows = await assertSucceeds(getDocs(query(
    collection(ownerDb, 'users', ownerUid, 'records', 'tasks', 'items')
  )));
  assert.equal(rows.size, 2);

  await assertSucceeds(commitScope(2, [
    { path: recordPath(), data: liveRecord('synthetic-task-1', 'tasks', 2, { title: 'edited synthetic task' }) }
  ]));
  const edited = (await getDoc(ref)).data();
  assert.equal(edited.revision, 2);
  assert.equal(edited.payload.title, 'edited synthetic task');
  assert.equal((await getDoc(doc(ownerDb, guardPath))).data().revision, 2);
});

test('four-record initial scope bootstrap accepts exact server timestamps and one guard revision', async () => {
  await reset();
  const writes = [
    { path: recordPath('bootstrap-task-a'), data: liveRecord('bootstrap-task-a') },
    { path: recordPath('bootstrap-task-b'), data: liveRecord('bootstrap-task-b') },
    { path: recordPath('bootstrap-project', 'projects'), data: liveRecord('bootstrap-project', 'projects') },
    { path: recordPath('bootstrap-history', 'activity'), data: tombstone('bootstrap-history', 'activity', 1) }
  ];
  await assertSucceeds(commitScope(1, writes, { bootstrap: true }));
  assert.equal((await getDoc(doc(ownerDb, guardPath))).data().revision, 1);
  for (const { path } of writes) assert.equal((await getDoc(doc(ownerDb, path))).exists(), true);
});

test('record writes without a matching atomic guard transition are denied', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertFails(setDoc(ref, liveRecord()));
  await assertFails(setDoc(ref, tombstone('synthetic-task-1', 'tasks', 1)));

  await assertSucceeds(setDoc(doc(ownerDb, guardPath), scopeGuard(1)));
  await assertFails(setDoc(ref, liveRecord()));
  await assertFails(commitScope(1, [{ path: recordPath(), data: liveRecord() }]));
  await assertFails(commitScope(3, [{ path: recordPath(), data: liveRecord() }]));
  assert.equal((await getDoc(ref)).exists(), false);
});

test('standalone monotonic guard bumps are harmless but invalidate stale writers', async () => {
  await reset();
  const guardRef = doc(ownerDb, guardPath);
  await assertSucceeds(setDoc(guardRef, scopeGuard(1)));
  // Guard-only bumps are permitted: they cannot change record documents.
  await assertSucceeds(updateDoc(guardRef, scopeGuard(2)));
  await assertFails(commitScope(2, [
    { path: recordPath(), data: liveRecord() }
  ]));
  assert.equal((await getDoc(doc(ownerDb, recordPath()))).exists(), false);

  await assertSucceeds(commitScope(3, [
    { path: recordPath(), data: liveRecord() }
  ]));
  assert.equal((await getDoc(guardRef)).data().revision, 3);
});

test('guard bootstrap and bumps require the exact shape, timestamp, and +1 revision', async () => {
  await reset();
  const guardRef = doc(ownerDb, guardPath);
  await assertFails(setDoc(guardRef, { revision: 2, updatedAt: serverTimestamp() }));
  await assertFails(setDoc(guardRef, { revision: 1, updatedAt: new Date() }));
  await assertFails(setDoc(guardRef, { revision: 1, updatedAt: serverTimestamp(), extra: true }));

  await assertSucceeds(setDoc(guardRef, scopeGuard(1)));
  await assertFails(updateDoc(guardRef, scopeGuard(1)));
  await assertFails(updateDoc(guardRef, scopeGuard(3)));
  await assertFails(updateDoc(guardRef, { revision: 2 }));
  await assertFails(updateDoc(guardRef, { ...scopeGuard(2), extra: true }));
  await assertFails(deleteDoc(guardRef));
  assert.equal((await getDoc(guardRef)).data().revision, 1);
});

test('concurrent stale complete-scope writers adding different records cannot both commit', async () => {
  await reset();
  await assertSucceeds(setDoc(doc(ownerDb, guardPath), scopeGuard(1)));
  const first = commitScope(2, [{
    path: recordPath('synthetic-concurrent-a'),
    data: liveRecord('synthetic-concurrent-a')
  }]);
  const second = commitScope(2, [{
    path: recordPath('synthetic-concurrent-b'),
    data: liveRecord('synthetic-concurrent-b')
  }]);
  const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const rows = await getDocs(collection(ownerDb, 'users', ownerUid, 'records', 'tasks', 'items'));
  assert.equal(rows.size, 1);
  assert.equal((await getDoc(doc(ownerDb, guardPath))).data().revision, 2);
});

test('concurrent edits against one record and one guard revision allow only one winner', async () => {
  await reset();
  await assertSucceeds(commitScope(1, [
    { path: recordPath(), data: liveRecord() }
  ], { bootstrap: true }));
  const writeA = commitScope(2, [{
    path: recordPath(),
    data: liveRecord('synthetic-task-1', 'tasks', 2, { title: 'writer A' })
  }]);
  const writeB = commitScope(2, [{
    path: recordPath(),
    data: liveRecord('synthetic-task-1', 'tasks', 2, { title: 'writer B' })
  }]);
  const results = await Promise.allSettled([writeA, writeB]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const finalRecord = (await getDoc(doc(ownerDb, recordPath()))).data();
  assert.equal(finalRecord.revision, 2);
  assert.ok(['writer A', 'writer B'].includes(finalRecord.payload.title));
  assert.equal((await getDoc(doc(ownerDb, guardPath))).data().revision, 2);
});

test('other users and anonymous clients cannot read or write records or guards', async () => {
  await reset();
  await seedLiveRecord();
  await seedGuard();
  for (const db of [otherDb, anonymousDb]) {
    const ref = doc(db, recordPath());
    const guardRef = doc(db, guardPath);
    await assertFails(getDoc(ref));
    await assertFails(setDoc(ref, liveRecord()));
    await assertFails(updateDoc(ref, { revision: 2 }));
    await assertFails(deleteDoc(ref));
    await assertFails(getDoc(guardRef));
    await assertFails(setDoc(guardRef, scopeGuard(1)));
    await assertFails(updateDoc(guardRef, scopeGuard(2)));
    await assertFails(deleteDoc(guardRef));
  }
});

test('only supported per-record collection names can be accessed or written', async () => {
  await reset();
  const unsupported = recordPath('synthetic-x', 'not-a-collection');
  await assertFails(getDoc(doc(ownerDb, unsupported)));
  await assertFails(commitScope(1, [{
    path: unsupported,
    data: liveRecord('synthetic-x', 'not-a-collection')
  }], { bootstrap: true }));
  await assertFails(deleteDoc(doc(ownerDb, unsupported)));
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

test('malformed live records are denied even with a valid guard bootstrap', async () => {
  const ref = recordPath();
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
    await assertFails(commitScope(1, [{ path: ref, data: candidate }], { bootstrap: true }));
  }
});

test('owner can atomically bootstrap a revision-1 tombstone preserving local deletion history', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(commitScope(1, [
    { path: recordPath(), data: tombstone('synthetic-task-1', 'tasks', 1) }
  ], { bootstrap: true }));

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

test('malformed initial tombstones are denied without consuming the guard bootstrap', async () => {
  await reset();
  const path = recordPath();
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
    await assertFails(commitScope(1, [{ path, data: candidate }], { bootstrap: true }));
  }
  await reset();
  await assertFails(commitScope(1, [{ path, data: tombstone('synthetic-task-1', 'tasks', 1) }], {
    bootstrap: true,
    db: anonymousDb
  }));
  await assertFails(commitScope(1, [{ path: recordPath('synthetic-task-1', 'tasks', otherUid), data: tombstone('synthetic-task-1', 'tasks', 1) }], {
    bootstrap: true,
    db: otherDb
  }));
});

test('an initial tombstone cannot be replaced, edited, deleted, or resurrected', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(commitScope(1, [
    { path: recordPath(), data: tombstone('synthetic-task-1', 'tasks', 1) }
  ], { bootstrap: true }));

  await assertFails(commitScope(2, [{ path: recordPath(), data: liveRecord('synthetic-task-1', 'tasks', 2) }]));
  await assertFails(commitScope(2, [{ path: recordPath(), data: tombstone('synthetic-task-1', 'tasks', 2) }]));
  await assertFails(updateDoc(ref, { revision: 2 }));
  await assertFails(deleteDoc(ref));

  const stored = (await assertSucceeds(getDoc(ref))).data();
  assert.equal(stored.revision, 1);
  assert.equal(stored.deleted, true);
  assert.equal('payload' in stored, false);
});

test('a live record can be tombstoned atomically, and tombstones cannot be deleted or resurrected', async () => {
  await reset();
  const ref = doc(ownerDb, recordPath());
  await assertSucceeds(commitScope(1, [{ path: recordPath(), data: liveRecord() }], { bootstrap: true }));
  await assertFails(deleteDoc(ref));

  await assertSucceeds(commitScope(2, [{ path: recordPath(), data: tombstone() }]));
  const deleted = (await assertSucceeds(getDoc(ref))).data();
  assert.equal(deleted.id, 'synthetic-task-1');
  assert.equal(deleted.collection, 'tasks');
  assert.equal(deleted.revision, 2);
  assert.equal(deleted.deleted, true);
  assert.equal('payload' in deleted, false);

  await assertFails(commitScope(3, [{ path: recordPath(), data: liveRecord('synthetic-task-1', 'tasks', 3) }]));
  await assertFails(deleteDoc(ref));
  await assertFails(commitScope(3, [{ path: recordPath(), data: liveRecord('synthetic-task-1', 'tasks', 1) }]));
});

test('malformed tombstones, non-monotonic revisions, and identity changes are denied', async () => {
  await reset();
  await assertSucceeds(commitScope(1, [{ path: recordPath(), data: liveRecord() }], { bootstrap: true }));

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
    await assertFails(commitScope(2, [{ path: recordPath(), data: candidate }]));
  }
  assert.equal((await getDoc(doc(ownerDb, guardPath))).data().revision, 1);
});

test('malformed existing live state fails closed instead of being repaired or converted', async () => {
  await reset();
  await seed(recordPath(), {
    id: 'synthetic-task-1', collection: 'tasks', revision: 1,
    deleted: false, payload: { title: 'synthetic task' }, extra: 'legacy malformed state', updatedAt: new Date()
  });
  await seedGuard(1);
  await assertFails(commitScope(2, [{ path: recordPath(), data: liveRecord('synthetic-task-1', 'tasks', 2) }]));
  await assertFails(commitScope(2, [{ path: recordPath(), data: tombstone() }]));
});
