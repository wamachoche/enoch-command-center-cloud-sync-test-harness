import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import {
  assertFails,
  initializeTestEnvironment
} from '@firebase/rules-unit-testing';
import {
  collection,
  doc,
  getDocFromServer,
  getDocsFromServer,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'firebase/firestore';
import { captureCompleteRecordScope, executeRecordSyncPlan } from '../record-firestore-client.mjs';
import { planRecordSync } from '../record-sync-safety.mjs';

const PROJECT_ID = 'demo-emulator';
assert.equal(PROJECT_ID, 'demo-emulator', 'the real-SDK test must target this exact demo project');
assert.ok(PROJECT_ID.startsWith('demo-'), 'never connect this test to a production Firebase project');
const OWNER_UID = 'synthetic-record-owner';
const OTHER_UID = 'synthetic-record-other';
const OWNER_EMAIL = 'enochmuuo691@gmail.com';
const rules = await readFile(new URL('../firestore-records.rules', import.meta.url), 'utf8');

let environment;
let ownerDb;
let serverReadCalls;

// The execution boundary receives actual modular Firestore SDK functions. The
// wrappers only record the explicit server-only read APIs used by capture.
const sdk = Object.freeze({
  doc,
  collection,
  getDocFromServer: (...args) => {
    serverReadCalls.push('getDocFromServer');
    return getDocFromServer(...args);
  },
  getDocsFromServer: (...args) => {
    serverReadCalls.push('getDocsFromServer');
    return getDocsFromServer(...args);
  },
  runTransaction,
  serverTimestamp
});

function emptyLocal(overrides = {}) {
  return {
    tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [],
    syncTombstones: [],
    ...overrides
  };
}

function planAgainst(snapshot, localData, { initial = false } = {}) {
  return planRecordSync({
    ownerId: OWNER_UID,
    localData,
    remoteDocuments: snapshot.remoteDocuments,
    baselineDocuments: initial ? null : snapshot.remoteDocuments,
    remoteSnapshotComplete: true,
    backupConfirmed: true,
    initialUploadPermission: initial,
    migrationChoice: localData.syncTombstones.length
      ? 'preserve-all-local-deletion-history'
      : initial ? 'confirm-no-legacy-deletion-history' : 'preserve-all-local-deletion-history'
  });
}

function scopeGuardPath(uid = OWNER_UID) {
  return `users/${uid}/recordScopes/records`;
}
function recordPath(uid, collectionName, id) {
  return `users/${uid}/records/${collectionName}/items/${id}`;
}

before(async () => {
  environment = await initializeTestEnvironment({ projectId: PROJECT_ID, firestore: { rules } });
});

after(async () => {
  await environment?.cleanup();
});

beforeEach(async () => {
  await environment.clearFirestore();
  // This context carries the exact UID and verified-email claims required by
  // firestore-records.rules; no Admin SDK or disabled-rules client is used here.
  ownerDb = environment.authenticatedContext(OWNER_UID, {
    email: OWNER_EMAIL,
    email_verified: true
  }).firestore();
  assert.equal(ownerDb.app.options.projectId, PROJECT_ID);
  serverReadCalls = [];
});

test('real modular SDK captures a server-only scope and commits initial multi-record upload, deletion, and tombstones', async () => {
  const initialSnapshot = await captureCompleteRecordScope({ sdk, db: ownerDb, ownerId: OWNER_UID });
  assert.equal(initialSnapshot.kind, 'complete-record-scope-snapshot');
  assert.equal(initialSnapshot.ownerId, OWNER_UID);
  assert.equal(initialSnapshot.guard, null);
  assert.deepEqual(initialSnapshot.remoteDocuments, []);
  assert.equal(serverReadCalls.filter(name => name === 'getDocFromServer').length, 2,
    'the scope guard must be read from the server before and after collection scans');
  assert.equal(serverReadCalls.filter(name => name === 'getDocsFromServer').length, 7,
    'all seven supported collections must be read from the server');
  assert.equal(serverReadCalls.length, 9, 'no cache-backed getDoc/getDocs API should be used');

  const localInitial = emptyLocal({
    tasks: [
      { id: 'task-keep', title: 'keep me', status: 'open' },
      { id: 'task-delete', title: 'delete me', status: 'open' }
    ],
    projects: [{ id: 'project-1', name: 'synthetic project' }],
    syncTombstones: [{ collection: 'activity', id: 'already-deleted-local-record' }]
  });
  const initialPlan = planAgainst(initialSnapshot, localInitial, { initial: true });
  assert.equal(initialPlan.writes.length, 4);
  assert.deepEqual(initialPlan.preservedTombstones, [
    { collection: 'activity', id: 'already-deleted-local-record' }
  ]);

  // Probe each expected-absence path with the same authenticated real SDK
  // before the transaction. This distinguishes missing-document get rules from
  // failures while evaluating the atomic write's after-state.
  for (const write of initialPlan.writes) {
    const { collection, id } = write.next;
    assert.equal((await getDocFromServer(doc(ownerDb, recordPath(OWNER_UID, collection, id)))).exists(), false);
  }
  console.log('real-sdk preflight: all four absent record gets allowed');

  const firstCommit = await executeRecordSyncPlan({
    sdk, db: ownerDb, snapshot: initialSnapshot, plan: initialPlan
  });
  assert.deepEqual(firstCommit, { status: 'committed', writes: 4, guardRevision: 1 });

  const uploadedScope = await captureCompleteRecordScope({ sdk, db: ownerDb, ownerId: OWNER_UID });
  assert.equal(uploadedScope.guard.revision, 1);
  assert.equal(uploadedScope.remoteDocuments.length, 4);
  const firstTombstone = uploadedScope.remoteDocuments.find(row => row.id === 'already-deleted-local-record');
  assert.deepEqual(firstTombstone, {
    schemaVersion: 1,
    ownerId: OWNER_UID,
    collection: 'activity',
    id: 'already-deleted-local-record',
    revision: 1,
    deleted: true,
    data: null
  });

  const localAfterDeletion = emptyLocal({
    tasks: [{ id: 'task-keep', title: 'keep me', status: 'open' }],
    projects: [{ id: 'project-1', name: 'synthetic project' }],
    syncTombstones: [
      { collection: 'activity', id: 'already-deleted-local-record' },
      { collection: 'tasks', id: 'task-delete' }
    ]
  });
  const deletionPlan = planAgainst(uploadedScope, localAfterDeletion);
  assert.equal(deletionPlan.writes.length, 1);
  assert.deepEqual(deletionPlan.preservedTombstones, [
    { collection: 'activity', id: 'already-deleted-local-record' },
    { collection: 'tasks', id: 'task-delete' }
  ]);
  const deletionCommit = await executeRecordSyncPlan({
    sdk, db: ownerDb, snapshot: uploadedScope, plan: deletionPlan
  });
  assert.deepEqual(deletionCommit, { status: 'committed', writes: 1, guardRevision: 2 });

  const finalScope = await captureCompleteRecordScope({ sdk, db: ownerDb, ownerId: OWNER_UID });
  assert.equal(finalScope.guard.revision, 2);
  assert.equal(finalScope.remoteDocuments.length, 4);
  assert.equal(finalScope.remoteDocuments.find(row => row.id === 'task-keep').deleted, false);
  assert.equal(finalScope.remoteDocuments.find(row => row.id === 'project-1').deleted, false);
  assert.deepEqual(finalScope.remoteDocuments.filter(row => row.deleted).map(({ collection, id }) => ({ collection, id })), [
    { collection: 'activity', id: 'already-deleted-local-record' },
    { collection: 'tasks', id: 'task-delete' }
  ]);
});

test('real transaction rejects a stale scope guard without writing, and rules deny another UID', async () => {
  const snapshot = await captureCompleteRecordScope({ sdk, db: ownerDb, ownerId: OWNER_UID });
  const stalePlan = planAgainst(snapshot, emptyLocal({ tasks: [{ id: 'stale-addition', title: 'must not land' }] }), { initial: true });

  // An allowed guard-only bump represents another concurrent scope mutation.
  // The client's actual Firestore transaction must detect it and fail closed.
  await setDoc(doc(ownerDb, scopeGuardPath()), { revision: 1, updatedAt: serverTimestamp() });
  const competingGuard = await getDocFromServer(doc(ownerDb, scopeGuardPath()));
  await updateDoc(doc(ownerDb, scopeGuardPath()), {
    revision: competingGuard.data().revision + 1,
    updatedAt: serverTimestamp()
  });
  await assert.rejects(
    executeRecordSyncPlan({ sdk, db: ownerDb, snapshot, plan: stalePlan }),
    error => error?.code === 'scope-guard-conflict'
  );
  assert.equal((await getDocFromServer(doc(ownerDb, recordPath(OWNER_UID, 'tasks', 'stale-addition')))).exists(), false);

  // Seed a second namespace only through the emulator test harness. The actual
  // authenticated owner client must not read across that UID boundary.
  await environment.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), recordPath(OTHER_UID, 'tasks', 'private-row')), {
      id: 'private-row', collection: 'tasks', revision: 1, deleted: false,
      payload: { title: 'belongs to another UID' }, updatedAt: new Date()
    });
  });
  await assertFails(getDocFromServer(doc(ownerDb, recordPath(OTHER_UID, 'tasks', 'private-row'))));
  await assertFails(getDocFromServer(doc(ownerDb, scopeGuardPath(OTHER_UID))));
});
