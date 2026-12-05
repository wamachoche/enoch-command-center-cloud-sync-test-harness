// Candidate-only Firestore Web SDK execution boundary. The SDK and database are
// injected; this module never initializes Firebase or enables production sync.
import {
  RECORD_COLLECTIONS,
  RecordSyncSafetyError,
  assertExecutableRecordSyncPlan,
  recordKey,
  sameRecordDocument
} from './record-sync-safety.mjs';
import {
  decodeRecordSnapshot,
  encodeRecordWrite
} from './record-firestore-adapter.mjs';

const block = (message, code = 'firestore-client-blocked') => {
  throw new RecordSyncSafetyError(message, code);
};
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const scopes = new WeakMap();
const MAX_TRANSACTION_READS = 500;
const MAX_TRANSACTION_WRITES = 500;

function assertSdk(sdk, db) {
  const required = [
    'doc', 'collection', 'getDocFromServer', 'getDocsFromServer',
    'runTransaction', 'serverTimestamp'
  ];
  const missing = required.filter(name => typeof sdk?.[name] !== 'function');
  if (missing.length || !db) {
    block(`Firestore Web SDK capabilities are unavailable: ${[...missing, ...(!db ? ['db'] : [])].join(', ')}.`, 'sdk-capability-missing');
  }
}

function guardReference(sdk, db, ownerId) {
  return sdk.doc(db, 'users', ownerId, 'recordScopes', 'records');
}
function recordsCollection(sdk, db, ownerId, collectionName) {
  return sdk.collection(db, 'users', ownerId, 'records', collectionName, 'items');
}
function exists(snapshot) {
  if (!snapshot || typeof snapshot.exists !== 'function') block('Firestore returned an unsupported document snapshot.', 'invalid-sdk-snapshot');
  return snapshot.exists();
}

function timestampParts(value) {
  if (!isObject(value) || !Number.isSafeInteger(value.seconds) ||
      !Number.isInteger(value.nanoseconds) || value.nanoseconds < 0 || value.nanoseconds >= 1_000_000_000) {
    return null;
  }
  if (typeof value.toDate === 'function') {
    try {
      const date = value.toDate();
      if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
    } catch { return null; }
  }
  return { seconds: value.seconds, nanoseconds: value.nanoseconds };
}

// Stable equality for Firestore maps and Timestamp instances, without losing
// timestamp precision or trusting object insertion order.
function canonicalStored(value, path = 'Firestore data') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) block(`${path} contains a non-finite number.`, 'invalid-stored-data');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (typeof value !== 'object') block(`${path} contains an unsupported Firestore value.`, 'invalid-stored-data');
  const timestamp = timestampParts(value);
  if (timestamp) return `@timestamp(${timestamp.seconds},${timestamp.nanoseconds})`;
  if (Array.isArray(value)) return `[${value.map((item, i) => canonicalStored(item, `${path}[${i}]`)).join(',')}]`;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) block(`${path} contains an unsupported Firestore value.`, 'invalid-stored-data');
  return `{${Object.keys(value).sort().map(key => {
    if (value[key] === undefined) block(`${path}.${key} is undefined.`, 'invalid-stored-data');
    return `${JSON.stringify(key)}:${canonicalStored(value[key], `${path}.${key}`)}`;
  }).join(',')}}`;
}

function validateGuard(snapshot) {
  if (!exists(snapshot)) return null;
  const data = snapshot.data();
  if (!isObject(data) || Object.keys(data).sort().join(',') !== 'revision,updatedAt' ||
      !Number.isSafeInteger(data.revision) || data.revision < 1 || !timestampParts(data.updatedAt)) {
    block('The record-scope guard is malformed; refusing to treat the owner scope as complete.', 'invalid-scope-guard');
  }
  return freezeDeep({ revision: data.revision, updatedAt: timestampParts(data.updatedAt) });
}
function sameGuard(a, b) {
  return a === null ? b === null : b !== null && a.revision === b.revision &&
    a.updatedAt.seconds === b.updatedAt.seconds && a.updatedAt.nanoseconds === b.updatedAt.nanoseconds;
}
function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}
function positiveLimit(value, fallback, name, max = Number.MAX_SAFE_INTEGER) {
  const limit = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) block(`${name} must be a positive safe integer no greater than ${max}.`, 'invalid-limit');
  return limit;
}

/**
 * Fetch a complete, server-only snapshot of the seven supported collections.
 * Guard reads bracket all collection scans. Only scopes captured by this exact
 * client instance can later be supplied to executeRecordSyncPlan.
 */
export async function captureCompleteRecordScope({
  sdk,
  db,
  ownerId,
  maxScopeDocuments = 499
}) {
  assertSdk(sdk, db);
  if (typeof ownerId !== 'string' || ownerId.length === 0 || ownerId.trim() !== ownerId || ownerId.includes('/')) {
    block('A valid authenticated owner ID is required.', 'invalid-identity');
  }
  const scopeLimit = positiveLimit(maxScopeDocuments, 499, 'maxScopeDocuments', 499);
  const guardRef = guardReference(sdk, db, ownerId);
  const before = validateGuard(await sdk.getDocFromServer(guardRef));
  const documents = [];
  const rawByKey = new Map();
  const logicalByKey = new Map();
  let count = 0;

  // No cache-backed getDoc/getDocs calls are accepted here. Every collection is
  // queried without a client-side limit, so a successful server query is the
  // complete collection result at that query's read time.
  for (const collectionName of RECORD_COLLECTIONS) {
    const result = await sdk.getDocsFromServer(recordsCollection(sdk, db, ownerId, collectionName));
    if (!result || !Array.isArray(result.docs)) block('Firestore did not return a complete server query snapshot.', 'incomplete-snapshot');
    count += result.docs.length;
    if (count > scopeLimit) block('The complete owner scope exceeds the configured safe snapshot limit.', 'scope-limit-exceeded');
    for (const snap of result.docs) {
      if (!snap || typeof snap.data !== 'function' || !snap.ref || typeof snap.ref.path !== 'string') {
        block('Firestore returned an unsupported query document snapshot.', 'invalid-sdk-snapshot');
      }
      const logical = decodeRecordSnapshot({ path: `/${snap.ref.path.replace(/^\//, '')}`, data: snap.data() }, ownerId);
      const key = recordKey(ownerId, logical.collection, logical.id);
      if (rawByKey.has(key)) block('The complete scope contains a duplicate record identity.', 'duplicate-identity');
      rawByKey.set(key, canonicalStored(snap.data()));
      logicalByKey.set(key, logical);
      documents.push(logical);
    }
  }
  const after = validateGuard(await sdk.getDocFromServer(guardRef));
  if (!sameGuard(before, after)) block('The owner-scope guard changed while the complete snapshot was being read; retry from a fresh snapshot.', 'scope-changed-during-scan');
  if (before === null && documents.length !== 0) {
    block('Records exist without the required scope guard; bootstrap is not safe.', 'missing-scope-guard');
  }

  const snapshot = Object.freeze({
    kind: 'complete-record-scope-snapshot',
    ownerId,
    guard: before,
    remoteDocuments: freezeDeep(documents)
  });
  scopes.set(snapshot, { sdk, db, ownerId, guard: before, rawByKey, logicalByKey, guardRef });
  return snapshot;
}

function validatePlanAgainstSnapshot(plan, snapshot, state, limits) {
  if (!plan || plan.kind !== 'record-sync-plan' || plan.ownerId !== state.ownerId ||
      !Array.isArray(plan.writes) || !Array.isArray(plan.preconditions) || plan.requiresCompleteScopeGuard !== true) {
    block('The planner output is invalid or belongs to a different owner.', 'invalid-plan');
  }
  if (snapshot.ownerId !== state.ownerId || !sameGuard(snapshot.guard, state.guard)) {
    block('The complete-scope snapshot identity or guard marker is invalid.', 'invalid-snapshot');
  }
  const preconditions = new Map();
  for (const condition of plan.preconditions) {
    if (!isObject(condition) || typeof condition.key !== 'string' ||
        !(condition.expected === null || isObject(condition.expected)) || preconditions.has(condition.key)) {
      block('The planner returned malformed or duplicate document preconditions.', 'invalid-plan');
    }
    preconditions.set(condition.key, condition.expected);
  }
  for (const [key, doc] of state.logicalByKey) {
    const expected = preconditions.get(key);
    if (expected === undefined || expected === null || !sameRecordDocument(expected, doc)) {
      block('The plan does not preserve every record from its complete remote snapshot.', 'incomplete-plan');
    }
  }
  const writes = new Map();
  for (const write of plan.writes) {
    if (!isObject(write) || typeof write.key !== 'string' || writes.has(write.key)) block('The planner returned malformed or duplicate writes.', 'invalid-plan');
    writes.set(write.key, write);
  }
  const identities = new Map([...state.logicalByKey].map(([key, doc]) => [key, { collection: doc.collection, id: doc.id }]));
  for (const [key, write] of writes) {
    if (!preconditions.has(key) || !isObject(write.next) ||
        (write.expected === null
          ? preconditions.get(key) !== null
          : !preconditions.get(key) || !sameRecordDocument(write.expected, preconditions.get(key)))) {
      block('A planned write does not match its exact document precondition.', 'invalid-plan');
    }
    const identity = { collection: write.next.collection, id: write.next.id };
    const expectedKey = recordKey(state.ownerId, identity.collection, identity.id);
    if (key !== expectedKey) block('A planned write identity does not match its key.', 'invalid-plan');
    identities.set(key, identity);
  }
  for (const [key, expected] of preconditions) {
    if (expected === null && !writes.has(key)) block('An absence precondition has no corresponding planned create.', 'invalid-plan');
    if (expected !== null && !state.logicalByKey.has(key)) block('The plan contains a record not present in its captured baseline.', 'invalid-plan');
  }
  for (const key of state.rawByKey.keys()) {
    if (!preconditions.has(key)) block('The plan omitted a record from the complete remote scope.', 'incomplete-plan');
  }
  if (preconditions.size + 1 > limits.maxTransactionReads || writes.size + 1 > limits.maxTransactionWrites) {
    block('The plan exceeds the safe atomic Firestore transaction limits.', 'atomic-limit-exceeded');
  }
  assertExecutableRecordSyncPlan(plan, {
    authenticatedOwnerScope: true,
    atomicTransaction: true,
    exactPreconditions: true,
    transactionalCompleteScopeGuard: true,
    maxAtomicReads: limits.maxTransactionReads - 1,
    maxAtomicWrites: limits.maxTransactionWrites - 1
  });
  return { preconditions, writes, identities };
}

/**
 * Atomically apply an unchanged planner plan. A transaction reads the guard
 * first, then every planned identity (including expected absences), compares
 * the exact raw stored documents captured during the server scan, and writes
 * only adapter-encoded planner changes plus one guard increment.
 */
export async function executeRecordSyncPlan({
  sdk,
  db,
  snapshot,
  plan,
  maxTransactionReads = 500,
  maxTransactionWrites = 500
}) {
  assertSdk(sdk, db);
  const state = snapshot && scopes.get(snapshot);
  if (!state) block('The snapshot was not produced by captureCompleteRecordScope in this client context.', 'untrusted-snapshot');
  if (state.sdk !== sdk || state.db !== db) {
    block('The complete snapshot belongs to a different Firestore client or database.', 'snapshot-context-mismatch');
  }
  const readLimit = positiveLimit(maxTransactionReads, 500, 'maxTransactionReads', MAX_TRANSACTION_READS);
  const writeLimit = positiveLimit(maxTransactionWrites, 500, 'maxTransactionWrites', MAX_TRANSACTION_WRITES);
  const { preconditions, writes, identities } = validatePlanAgainstSnapshot(plan, snapshot, state, {
    maxTransactionReads: readLimit,
    maxTransactionWrites: writeLimit
  });
  if (writes.size > 0 && state.guard?.revision === Number.MAX_SAFE_INTEGER) {
    block('The scope-guard revision cannot be safely incremented.', 'scope-guard-exhausted');
  }
  const guardRef = guardReference(sdk, db, state.ownerId);

  return sdk.runTransaction(db, async transaction => {
    // Firestore Web transactions do not support query reads. This first read is
    // the stable scope token: every permitted record mutation must bump it in
    // the same atomic commit, closing the concurrent insert/delete gap.
    const guardSnapshot = await transaction.get(guardRef);
    const currentGuard = validateGuard(guardSnapshot);
    if (!sameGuard(currentGuard, state.guard)) block('The record-scope guard changed since the complete snapshot; retry planning.', 'scope-guard-conflict');

    const refs = [];
    for (const [key] of preconditions) {
      const identity = identities.get(key);
      if (!identity) block('A transaction precondition has no safe Firestore identity.', 'invalid-plan');
      refs.push([key, sdk.doc(db, 'users', state.ownerId, 'records', identity.collection, 'items', identity.id)]);
    }
    for (const [key, ref] of refs) {
      const docSnapshot = await transaction.get(ref);
      const expected = preconditions.get(key);
      const found = exists(docSnapshot);
      if (expected === null) {
        if (found) block('A record expected to be absent now exists.', 'record-precondition-conflict');
        continue;
      }
      if (!found) block('A record in the captured baseline is now missing.', 'record-precondition-conflict');
      const actualRaw = canonicalStored(docSnapshot.data());
      if (actualRaw !== state.rawByKey.get(key)) {
        block('A stored record changed after the complete snapshot, including its exact stored fields.', 'record-precondition-conflict');
      }
      const logical = decodeRecordSnapshot({
        path: `/${docSnapshot.ref?.path ?? docSnapshot._key?.path?.segments?.join('/') ?? ''}`,
        data: docSnapshot.data()
      }, state.ownerId);
      if (!sameRecordDocument(logical, expected)) block('A stored record no longer matches the planner baseline.', 'record-precondition-conflict');
    }

    if (writes.size === 0) return { status: 'no-op', writes: 0, guardRevision: state.guard?.revision ?? null };
    const timestamp = sdk.serverTimestamp();
    for (const write of plan.writes) {
      const encoded = encodeRecordWrite(write, state.ownerId, timestamp);
      const ref = sdk.doc(db, ...encoded.path.split('/').filter(Boolean));
      if (encoded.operation === 'create') transaction.set(ref, encoded.data);
      else if (encoded.operation === 'update') transaction.update(ref, encoded.data);
      else block('The adapter returned an unsupported write operation.', 'invalid-write');
    }
    transaction.set(guardRef, {
      revision: (state.guard?.revision ?? 0) + 1,
      updatedAt: timestamp
    });
    return { status: 'committed', writes: writes.size, guardRevision: (state.guard?.revision ?? 0) + 1 };
  });
}
