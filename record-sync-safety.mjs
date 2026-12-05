// Candidate-only, pure planner for record-oriented dashboard sync.
// It performs no I/O and never uploads or mutates the caller's data.
export const RECORD_COLLECTIONS = Object.freeze([
  'tasks', 'jobs', 'projects', 'portfolio', 'trades', 'money', 'activity'
]);
export const RECORD_SCHEMA_VERSION = 1;

const COLLECTION_SET = new Set(RECORD_COLLECTIONS);
const DOCUMENT_FIELDS = ['schemaVersion', 'ownerId', 'collection', 'id', 'revision', 'deleted', 'data'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class RecordSyncSafetyError extends Error {
  constructor(message, code = 'record-sync-blocked') {
    super(message);
    this.name = 'RecordSyncSafetyError';
    this.code = code;
  }
}
function block(message, code) { throw new RecordSyncSafetyError(message, code); }

function assertString(value, label, maxBytes = 512) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value ||
      new TextEncoder().encode(value).byteLength > maxBytes) {
    block(`${label} must be a non-empty, trimmed string (maximum ${maxBytes} UTF-8 bytes).`, 'invalid-identity');
  }
}

function assertJson(value, path = 'record data', seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) block(`${path} contains a non-finite number.`, 'invalid-data');
    return;
  }
  if (typeof value !== 'object') block(`${path} is not JSON-safe.`, 'invalid-data');
  if (seen.has(value)) block(`${path} contains a cycle.`, 'invalid-data');
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    seen.add(value);
    for (let i = 0; i < value.length; i++) {
      if (!(i in value)) block(`${path} contains a sparse array.`, 'invalid-data');
      assertJson(value[i], `${path}[${i}]`, seen);
    }
    seen.delete(value);
    return;
  }
  if (proto !== Object.prototype && proto !== null) block(`${path} must contain plain JSON objects only.`, 'invalid-data');
  seen.add(value);
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) block(`${path}.${key} is undefined.`, 'invalid-data');
    assertJson(value[key], `${path}.${key}`, seen);
  }
  seen.delete(value);
}

function cloneJson(value) {
  assertJson(value);
  return JSON.parse(JSON.stringify(value));
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sameRecordDocument(a, b) {
  return canonical(a) === canonical(b);
}

export function recordKey(ownerId, collection, id) {
  assertString(ownerId, 'ownerId');
  if (!COLLECTION_SET.has(collection)) block(`Unsupported record collection “${collection}”.`, 'invalid-identity');
  assertString(id, 'record id');
  // Tuple JSON avoids delimiter ambiguity and scopes a record to its owner.
  // The hex Firestore key is at most 1,400 ASCII bytes (under Firestore's
  // document-ID limit), even when owner and source IDs are long.
  const tuple = JSON.stringify([ownerId, collection, id]);
  if (new TextEncoder().encode(tuple).byteLength > 700) {
    block('Combined owner and record identity is too long for a safe document key.', 'invalid-identity');
  }
  return tuple;
}

// A Firestore-safe, injective document ID for the identity tuple. A backend
// must still place it below the authenticated owner's namespace and enforce
// ownerId/collection/id immutability in rules.
export function recordDocumentId(ownerId, collection, id) {
  const bytes = new TextEncoder().encode(recordKey(ownerId, collection, id));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

function makeDocument(ownerId, collection, id, revision, deleted, data) {
  const doc = {
    schemaVersion: RECORD_SCHEMA_VERSION,
    ownerId,
    collection,
    id,
    revision,
    deleted,
    data: deleted ? null : cloneJson(data)
  };
  return validateRecordDocument(doc, ownerId);
}

export function validateRecordDocument(input, expectedOwnerId) {
  assertString(expectedOwnerId, 'expected ownerId');
  if (!isObject(input)) block('A record document must be an object.', 'invalid-document');
  const fields = Object.keys(input).sort();
  if (canonical(fields) !== canonical([...DOCUMENT_FIELDS].sort())) {
    block('A record document has missing or undocumented fields.', 'invalid-document');
  }
  if (input.schemaVersion !== RECORD_SCHEMA_VERSION) block('Unsupported record document schema version.', 'invalid-document');
  if (input.ownerId !== expectedOwnerId) block('Record document belongs to a different owner.', 'owner-mismatch');
  assertString(input.ownerId, 'document ownerId');
  if (!COLLECTION_SET.has(input.collection)) block('Record document collection is not supported.', 'invalid-document');
  assertString(input.id, 'document id');
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) block('Record revision must be a positive safe integer.', 'invalid-document');
  if (typeof input.deleted !== 'boolean') block('Record deleted marker must be boolean.', 'invalid-document');
  if (input.deleted) {
    if (input.data !== null) block('A tombstone must not contain a live payload.', 'invalid-document');
  } else {
    if (!isObject(input.data)) block('A live record payload must be an object.', 'invalid-document');
    if (Object.hasOwn(input.data, 'id')) block('Record payload must not duplicate its immutable id.', 'invalid-document');
    assertJson(input.data);
  }
  return {
    schemaVersion: input.schemaVersion,
    ownerId: input.ownerId,
    collection: input.collection,
    id: input.id,
    revision: input.revision,
    deleted: input.deleted,
    data: input.deleted ? null : cloneJson(input.data)
  };
}

function normalizeDocuments(input, ownerId, label) {
  if (!Array.isArray(input)) block(`${label} must be a complete array of record documents.`, 'incomplete-snapshot');
  const byKey = new Map();
  for (const row of input) {
    const doc = validateRecordDocument(row, ownerId);
    const key = recordKey(ownerId, doc.collection, doc.id);
    if (byKey.has(key)) block(`${label} contains duplicate identity ${doc.collection}:${doc.id}.`, 'duplicate-identity');
    byKey.set(key, doc);
  }
  return byKey;
}

function normalizeDashboardState(data, ownerId) {
  if (!isObject(data)) block('Dashboard state must be an object.', 'invalid-local-state');
  for (const collection of RECORD_COLLECTIONS) {
    if (!Array.isArray(data[collection])) block(`Dashboard collection “${collection}” must be a list.`, 'invalid-local-state');
  }
  if (!Array.isArray(data.syncTombstones)) {
    block('Local deletion history is missing or malformed; sync is blocked.', 'invalid-local-history');
  }
  const active = new Map();
  for (const collection of RECORD_COLLECTIONS) {
    for (const row of data[collection]) {
      if (!isObject(row)) block(`Dashboard ${collection} contains a malformed row.`, 'ambiguous-row');
      assertString(row.id, `${collection} record id`);
      const key = recordKey(ownerId, collection, row.id);
      if (active.has(key)) block(`Dashboard ${collection} contains duplicate id “${row.id}”.`, 'duplicate-identity');
      const payload = Object.create(null);
      for (const field of Object.keys(row)) {
        if (field !== 'id') payload[field] = row[field];
      }
      assertJson(payload, `${collection}:${row.id}`);
      active.set(key, { collection, id: row.id, data: cloneJson(payload) });
    }
  }
  const deleted = new Map();
  for (const row of data.syncTombstones) {
    if (!isObject(row) || Object.keys(row).some(field => field !== 'collection' && field !== 'id') ||
        !COLLECTION_SET.has(row.collection)) {
      block('Local deletion history contains an invalid tombstone.', 'invalid-local-history');
    }
    assertString(row.id, 'local tombstone id');
    const key = recordKey(ownerId, row.collection, row.id);
    if (deleted.has(key)) block(`Local deletion history duplicates ${row.collection}:${row.id}.`, 'duplicate-identity');
    deleted.set(key, { collection: row.collection, id: row.id });
  }
  for (const key of active.keys()) {
    if (deleted.has(key)) block('A record is both live and tombstoned locally; explicit review is required.', 'local-resurrection');
  }
  return { active, deleted };
}

function sortDocuments(documents) {
  return [...documents].sort((a, b) =>
    a.collection.localeCompare(b.collection) || a.id.localeCompare(b.id));
}
function cloneDocumentMap(map) { return new Map([...map].map(([key, value]) => [key, value && cloneJson(value)])); }
function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}

function createPlan({ ownerId, remote, baseline, local, initial }) {
  const keys = new Set([...remote.keys(), ...(baseline?.keys() ?? []), ...local.active.keys(), ...local.deleted.keys()]);
  const writes = [];
  const result = cloneDocumentMap(remote);
  const expectedByKey = new Map(remote);

  for (const key of keys) {
    const before = baseline?.get(key) ?? null;
    const current = remote.get(key) ?? null;
    const live = local.active.get(key) ?? null;
    const localDeletion = local.deleted.get(key) ?? null;

    if (before?.deleted) {
      if (live) block(`Deleted identity ${before.collection}:${before.id} cannot be restored.`, 'resurrection');
      if (!localDeletion) block(`Local deletion history is missing ${before.collection}:${before.id}.`, 'history-loss');
    }
    if (before && !current) {
      block(`Remote document ${before.collection}:${before.id} disappeared; deletion history cannot be verified.`, 'remote-history-loss');
    }
    if (before?.deleted && current && !current.deleted) {
      block(`Remote tombstone ${before.collection}:${before.id} was resurrected.`, 'resurrection');
    }
    if (localDeletion && live) block(`Identity ${localDeletion.collection}:${localDeletion.id} is both live and deleted.`, 'local-resurrection');

    let desired = null;
    if (live) {
      const revision = before ? before.revision + (sameRecordDocument(before, makeDocument(ownerId, live.collection, live.id, before.revision, false, live.data)) ? 0 : 1) : 1;
      desired = makeDocument(ownerId, live.collection, live.id, revision, false, live.data);
    } else if (localDeletion) {
      if (before && !before.deleted) desired = makeDocument(ownerId, localDeletion.collection, localDeletion.id, before.revision + 1, true, null);
      else if (!before) desired = makeDocument(ownerId, localDeletion.collection, localDeletion.id, 1, true, null);
      else desired = before;
    } else if (before && !before.deleted) {
      block(`Previously synced ${before.collection}:${before.id} vanished without a local tombstone.`, 'unexplained-absence');
    }

    if (current && !before && desired && sameRecordDocument(current, desired)) {
      // Idempotent retry after the previous atomic commit succeeded.
      continue;
    }
    if (current && before && sameRecordDocument(current, desired)) continue;
    if (current && before && !sameRecordDocument(current, before)) {
      block(`Concurrent revision conflict for ${current.collection}:${current.id}.`, 'revision-conflict');
    }
    if (current && !desired) {
      block(`Unrecognized remote document ${current.collection}:${current.id}; refusing to discard it.`, 'remote-only-record');
    }
    if (!current && before) {
      block(`Remote history for ${before.collection}:${before.id} is missing.`, 'remote-history-loss');
    }
    if (desired) {
      const expected = current ? cloneJson(current) : null;
      writes.push({ key, expected, next: desired });
      result.set(key, desired);
      expectedByKey.set(key, expected);
    }
  }

  writes.sort((a, b) => a.next.collection.localeCompare(b.next.collection) || a.next.id.localeCompare(b.next.id));
  const preconditions = [...expectedByKey.entries()].map(([key, expected]) => ({ key, expected: expected ? cloneJson(expected) : null }));
  const resultingDocuments = sortDocuments([...result.values()].map(cloneJson));
  const preservedTombstones = resultingDocuments.filter(doc => doc.deleted).map(doc => ({ collection: doc.collection, id: doc.id }));
  return deepFreeze({
    kind: 'record-sync-plan',
    schemaVersion: RECORD_SCHEMA_VERSION,
    ownerId,
    initial,
    writes: Object.freeze(writes.map(write => Object.freeze({ ...write, expected: write.expected && Object.freeze(write.expected), next: Object.freeze(write.next) }))),
    preconditions: Object.freeze(preconditions.map(item => Object.freeze(item))),
    resultingDocuments: Object.freeze(resultingDocuments),
    preservedTombstones: Object.freeze(preservedTombstones),
    requiresCompleteScopeGuard: true,
    requirements: Object.freeze([
      'authenticated owner-scoped reads and writes',
      'one atomic transaction for all preconditions and writes',
      'exact document revision/content precondition checks',
      'transactional complete-scope guard against concurrent inserts/deletes'
    ])
  });
}

/**
 * Plan safe per-record changes only. Never performs writes.
 * For initial setup, baselineDocuments must be null and the caller must
 * explicitly acknowledge both an offline backup and upload of the selected
 * migration, including its complete local deletion history.
 */
export function planRecordSync({
  ownerId,
  localData,
  remoteDocuments,
  baselineDocuments = null,
  remoteSnapshotComplete = false,
  backupConfirmed = false,
  initialUploadPermission = false,
  migrationChoice = null
}) {
  assertString(ownerId, 'ownerId');
  if (remoteSnapshotComplete !== true) block('Remote owner scope is not confirmed complete.', 'incomplete-snapshot');
  if (backupConfirmed !== true) block('An explicit, verified local backup is required before planning writes.', 'backup-required');
  const local = normalizeDashboardState(localData, ownerId);
  const remote = normalizeDocuments(remoteDocuments, ownerId, 'Remote snapshot');
  const baseline = baselineDocuments === null ? null : normalizeDocuments(baselineDocuments, ownerId, 'Baseline snapshot');

  if (baseline === null) {
    if (remote.size !== 0) block('Initial upload is allowed only when the confirmed remote scope is empty.', 'initial-upload-conflict');
    if (initialUploadPermission !== true) block('Initial upload requires explicit user permission.', 'initial-upload-permission');
    const expectedChoice = local.deleted.size ? 'preserve-all-local-deletion-history' : 'confirm-no-legacy-deletion-history';
    if (migrationChoice !== expectedChoice) {
      block(`Explicit migration choice required: “${expectedChoice}”.`, 'migration-choice-required');
    }
    const plan = createPlan({ ownerId, remote, baseline: null, local, initial: true });
    return plan;
  }

  if (migrationChoice !== 'preserve-all-local-deletion-history') {
    block('Explicit migration choice to preserve all local deletion history is required.', 'migration-choice-required');
  }
  return createPlan({ ownerId, remote, baseline, local, initial: false });
}

/**
 * Fail-closed integration gate. Capability flags are declarations the backend
 * adapter must substantiate; this pure module cannot prove backend semantics.
 */
export function assertExecutableRecordSyncPlan(plan, capabilities = {}) {
  if (!plan || plan.kind !== 'record-sync-plan' || plan.schemaVersion !== RECORD_SCHEMA_VERSION) {
    block('Invalid record sync plan.', 'invalid-plan');
  }
  if (!Array.isArray(plan.writes) || !Array.isArray(plan.preconditions) || plan.requiresCompleteScopeGuard !== true) {
    block('Plan is incomplete or lacks its complete-scope guard.', 'incomplete-plan');
  }
  const required = ['authenticatedOwnerScope', 'atomicTransaction', 'exactPreconditions', 'transactionalCompleteScopeGuard'];
  const missing = required.filter(capability => capabilities[capability] !== true);
  if (missing.length) block(`Backend cannot safely execute this plan; missing guarantees: ${missing.join(', ')}.`, 'backend-guarantee-missing');
  if (!Number.isSafeInteger(capabilities.maxAtomicWrites) || capabilities.maxAtomicWrites < plan.writes.length) {
    block('Backend atomic write limit is unknown or too small for this plan.', 'atomic-limit-unknown');
  }
  if (!Number.isSafeInteger(capabilities.maxAtomicReads) || capabilities.maxAtomicReads < plan.preconditions.length) {
    block('Backend atomic read limit is unknown or too small for this plan.', 'atomic-limit-unknown');
  }
  return true;
}

// Minimal adapter-side transaction checklist. The executor must first read the
// complete owner scope under a transactional guard, then compare every entry
// in preconditions byte-for-byte/canonically before applying writes together.
export function assertTransactionSnapshotMatches(plan, actualDocuments, actualScopeComplete) {
  if (!plan || plan.kind !== 'record-sync-plan') block('Invalid record sync plan.', 'invalid-plan');
  if (actualScopeComplete !== true) block('Transaction did not read a complete owner scope.', 'incomplete-snapshot');
  const actual = normalizeDocuments(actualDocuments, plan.ownerId, 'Transactional snapshot');
  const conditions = new Map(plan.preconditions.map(item => [item.key, item.expected]));
  const covered = new Set(conditions.keys());
  for (const key of actual.keys()) if (!covered.has(key)) block('An unplanned remote identity appeared after planning.', 'revision-conflict');

  // Atomic retry can observe either the whole pre-write state or the whole
  // committed state, never a mixture. This rejects partially applied batches.
  const writeStates = plan.writes.map(write => {
    const found = actual.get(write.key) ?? null;
    const isBefore = write.expected === null ? found === null : Boolean(found && sameRecordDocument(found, write.expected));
    const isAfter = Boolean(found && sameRecordDocument(found, write.next));
    if (!isBefore && !isAfter) block('A record revision changed after planning.', 'revision-conflict');
    return isAfter ? 'after' : 'before';
  });
  if (writeStates.includes('before') && writeStates.includes('after')) {
    block('Only part of the planned atomic batch is present.', 'revision-conflict');
  }

  const writeKeys = new Set(plan.writes.map(write => write.key));
  for (const [key, expected] of conditions) {
    if (writeKeys.has(key)) continue;
    const found = actual.get(key) ?? null;
    if (expected === null ? found !== null : (!found || !sameRecordDocument(found, expected))) {
      block('A non-written record changed after planning.', 'revision-conflict');
    }
  }
  const expectedBeforeCount = [...conditions.values()].filter(value => value !== null).length;
  const expectedCreateCount = [...conditions.values()].filter(value => value === null).length;
  const isFullyApplied = writeStates.length > 0 && writeStates.every(state => state === 'after');
  const allowedSize = isFullyApplied ? expectedBeforeCount + expectedCreateCount : expectedBeforeCount;
  if (actual.size !== allowedSize) block('Transactional owner scope changed since planning.', 'revision-conflict');
  return true;
}
