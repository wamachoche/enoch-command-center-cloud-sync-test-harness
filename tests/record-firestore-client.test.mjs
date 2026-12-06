import test from 'node:test';
import assert from 'node:assert/strict';
import { captureCompleteRecordScope, executeRecordSyncPlan } from '../record-firestore-client.mjs';
import { planRecordSync } from '../record-sync-safety.mjs';

const uid = 'user-123';
const ts = (seconds = 1_700_000_000, nanoseconds = 123_000_000) => ({
  seconds, nanoseconds,
  toDate() { return new Date(seconds * 1000 + nanoseconds / 1_000_000); }
});
const liveStored = (id = 'task-a', revision = 1, payload = { title: 'Keep me' }) => ({
  id, collection: 'tasks', revision, deleted: false, payload, updatedAt: ts()
});
const recordPath = (collection = 'tasks', id = 'task-a') => `users/${uid}/records/${collection}/items/${id}`;
const guardPath = `users/${uid}/recordScopes/records`;

function clone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.toDate === 'function' && Number.isSafeInteger(value.seconds)) return ts(value.seconds, value.nanoseconds);
  if (Array.isArray(value)) return value.map(clone);
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
}
function snap(path, value) {
  return {
    ref: { path },
    exists: () => value !== undefined,
    data: () => value === undefined ? undefined : clone(value)
  };
}
function makeFake({ guard = { revision: 1, updatedAt: ts() }, records = {} } = {}) {
  const state = {
    docs: new Map(Object.entries(records).map(([path, value]) => [path, clone(value)])),
    guard: guard === null ? undefined : clone(guard),
    guardReads: 0,
    serverCollectionReads: [],
    writes: [],
    transactionReads: [],
    onCollectionRead: null,
    onSecondGuardRead: null
  };
  const ref = path => ({ path });
  const sdk = {
    doc(_db, ...parts) { return ref(parts.join('/')); },
    collection(_db, ...parts) { return { path: parts.join('/') }; },
    serverTimestamp() { return { __serverTimestamp: true }; },
    async getDocFromServer(documentRef) {
      if (documentRef.path === guardPath) {
        state.guardReads++;
        if (state.guardReads === 2 && state.onSecondGuardRead) state.onSecondGuardRead();
        return snap(documentRef.path, state.guard);
      }
      return snap(documentRef.path, state.docs.get(documentRef.path));
    },
    async getDocsFromServer(collectionRef) {
      state.serverCollectionReads.push(collectionRef.path);
      if (state.onCollectionRead) state.onCollectionRead(collectionRef.path);
      const prefix = `${collectionRef.path}/`;
      const docs = [...state.docs.entries()]
        .filter(([path]) => path.startsWith(prefix))
        .map(([path, value]) => snap(path, value));
      return { docs };
    },
    async runTransaction(_db, callback) {
      const pending = [];
      let writesStarted = false;
      const transaction = {
        async get(documentRef) {
          assert.equal(writesStarted, false, 'all transaction reads must precede writes');
          state.transactionReads.push(documentRef.path);
          if (documentRef.path === guardPath) return snap(documentRef.path, state.guard);
          return snap(documentRef.path, state.docs.get(documentRef.path));
        },
        set(documentRef, data) {
          writesStarted = true;
          pending.push(['set', documentRef.path, clone(data)]);
        },
        update(documentRef, data) {
          writesStarted = true;
          pending.push(['update', documentRef.path, clone(data)]);
        }
      };
      const result = await callback(transaction);
      for (const [operation, path, data] of pending) {
        const resolved = Object.fromEntries(Object.entries(data).map(([key, value]) => [
          key, value?.__serverTimestamp ? ts(1_800_000_000, 0) : value
        ]));
        if (operation === 'update' && !state.docs.has(path)) throw new Error(`missing update target ${path}`);
        if (path === guardPath) state.guard = resolved;
        else state.docs.set(path, resolved);
        state.writes.push({ operation, path, data: resolved });
      }
      return result;
    }
  };
  return { sdk, db: {}, state };
}
function emptyLocal(overrides = {}) {
  return { tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [], syncTombstones: [], ...overrides };
}
function createPlanFor(snapshot, localData) {
  return planRecordSync({
    ownerId: uid,
    localData,
    remoteDocuments: snapshot.remoteDocuments,
    baselineDocuments: snapshot.remoteDocuments,
    remoteSnapshotComplete: true,
    backupConfirmed: true,
    migrationChoice: 'preserve-all-local-deletion-history'
  });
}
async function capture(fake) {
  return captureCompleteRecordScope({ sdk: fake.sdk, db: fake.db, ownerId: uid });
}
function expectCode(promise, code) {
  return assert.rejects(promise, error => error?.code === code);
}

test('server-scans all seven collections and returns the exact complete logical documents', async () => {
  const fake = makeFake({ records: { [recordPath()]: liveStored() } });
  const snapshot = await capture(fake);
  assert.equal(snapshot.kind, 'complete-record-scope-snapshot');
  assert.equal(snapshot.remoteDocuments.length, 1);
  assert.deepEqual(snapshot.remoteDocuments[0], {
    schemaVersion: 1, ownerId: uid, collection: 'tasks', id: 'task-a', revision: 1,
    deleted: false, data: { title: 'Keep me' }
  });
  assert.equal(fake.state.guardReads, 2);
  assert.equal(fake.state.serverCollectionReads.length, 7);
  assert.ok(fake.state.serverCollectionReads.every(path => path.includes('/records/')));
});

test('rejects a guard revision change during the seven-collection scan', async () => {
  const fake = makeFake();
  fake.state.onCollectionRead = () => {
    fake.state.guard = { revision: 2, updatedAt: ts(1_700_000_001) };
    fake.state.onCollectionRead = null;
  };
  await expectCode(capture(fake), 'scope-changed-during-scan');
});

test('missing guard is bootstrap-safe only when every scanned collection is empty', async () => {
  const empty = makeFake({ guard: null });
  const snapshot = await capture(empty);
  assert.equal(snapshot.guard, null);
  assert.equal(snapshot.remoteDocuments.length, 0);
  const populated = makeFake({ guard: null, records: { [recordPath()]: liveStored() } });
  await expectCode(capture(populated), 'missing-scope-guard');
});

test('transaction checks guard first and blocks a changed scope before writing', async () => {
  const fake = makeFake();
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'new-task', title: 'new' }] }));
  fake.state.guard = { revision: 2, updatedAt: ts(1_700_000_001) };
  await expectCode(executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan }), 'scope-guard-conflict');
  assert.equal(fake.state.writes.length, 0);
});

test('a changed existing record is rejected through its required guard revision bump', async () => {
  const fake = makeFake({ records: { [recordPath()]: liveStored() } });
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'task-a', title: 'edited locally' }] }));
  fake.state.docs.set(recordPath(), liveStored('task-a', 1, { title: 'changed remotely' }));
  fake.state.guard = { revision: 2, updatedAt: ts(1_700_000_001) };
  await expectCode(executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan }), 'scope-guard-conflict');
  assert.equal(fake.state.writes.length, 0);
});

test('a record created after scanning is rejected through its required guard revision bump', async () => {
  const fake = makeFake();
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'new-task', title: 'new' }] }));
  fake.state.docs.set(recordPath('tasks', 'new-task'), liveStored('new-task'));
  fake.state.guard = { revision: 1, updatedAt: ts(1_700_000_001) };
  await expectCode(executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan }), 'scope-guard-conflict');
  assert.equal(fake.state.writes.length, 0);
});

test('valid create writes planner data and increments the guard exactly once atomically', async () => {
  const fake = makeFake();
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'new-task', title: 'new', priority: 3 }] }));
  const result = await executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan });
  assert.deepEqual(result, { status: 'committed', writes: 1, guardRevision: 2 });
  assert.equal(fake.state.docs.get(recordPath('tasks', 'new-task')).revision, 1);
  assert.deepEqual(fake.state.docs.get(recordPath('tasks', 'new-task')).payload, { title: 'new', priority: 3 });
  assert.equal(fake.state.guard.revision, 2);
  assert.equal(fake.state.writes.length, 2);
  assert.equal(fake.state.writes.filter(write => write.path === guardPath).length, 1);
  assert.deepEqual(fake.state.transactionReads, [guardPath]);
});

test('valid deletion writes an immutable tombstone and increments guard once', async () => {
  const fake = makeFake({ records: { [recordPath()]: liveStored() } });
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ syncTombstones: [{ collection: 'tasks', id: 'task-a' }] }));
  const result = await executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan });
  assert.equal(result.status, 'committed');
  assert.equal(fake.state.docs.get(recordPath()).deleted, true);
  assert.equal(fake.state.docs.get(recordPath()).revision, 2);
  assert.equal('payload' in fake.state.docs.get(recordPath()), false);
  assert.equal(fake.state.guard.revision, 2);
  assert.equal(fake.state.writes.length, 2);
});

test('rejects a plan with a missing expected-absence precondition', async () => {
  const fake = makeFake();
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'new-task', title: 'new' }] }));
  const malformed = { ...plan, preconditions: [] };
  await expectCode(executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan: malformed }), 'invalid-plan');
  assert.equal(fake.state.writes.length, 0);
});

test('rejects unsupported scope and transaction limits before any transaction write', async () => {
  const fake = makeFake();
  const snapshot = await capture(fake);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'new-task', title: 'new' }] }));
  await expectCode(executeRecordSyncPlan({ sdk: fake.sdk, db: fake.db, snapshot, plan, maxTransactionWrites: 1 }), 'atomic-limit-exceeded');
  assert.equal(fake.state.writes.length, 0);
});

test('complete snapshots are deeply immutable, including the guard timestamp marker', async () => {
  const fake = makeFake();
  const snapshot = await capture(fake);
  assert.ok(Object.isFrozen(snapshot.guard));
  assert.ok(Object.isFrozen(snapshot.guard.updatedAt));
  assert.throws(() => { snapshot.guard.updatedAt.seconds = 7; }, TypeError);
  assert.equal(snapshot.guard.updatedAt.seconds, 1_700_000_000);
});

test('snapshot captured from one Firestore client/database cannot execute against another', async () => {
  const source = makeFake();
  const snapshot = await capture(source);
  const plan = createPlanFor(snapshot, emptyLocal({ tasks: [{ id: 'new-task', title: 'new' }] }));
  const other = makeFake();
  await expectCode(executeRecordSyncPlan({
    sdk: other.sdk, db: other.db, snapshot, plan
  }), 'snapshot-context-mismatch');
  assert.equal(other.state.writes.length, 0);
  assert.equal(other.state.guard.revision, 1);
});
