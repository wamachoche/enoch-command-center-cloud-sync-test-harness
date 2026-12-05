// Candidate-only, pure translation between planner documents and the exact
// Firestore record shapes declared by firestore-records.rules. This module does
// not perform reads, writes, transactions, or server-side validation.
import {
  RECORD_COLLECTIONS,
  RECORD_SCHEMA_VERSION,
  RecordSyncSafetyError,
  recordKey,
  validateRecordDocument
} from './record-sync-safety.mjs';

const collectionSet = new Set(RECORD_COLLECTIONS);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const block = (message, code = 'firestore-adapter-blocked') => {
  throw new RecordSyncSafetyError(message, code);
};
const hasExactKeys = (value, keys) => {
  if (!isObject(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, i) => key === expected[i]);
};

function assertPathSegment(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value ||
      value.includes('/') || value === '.' || value === '..' || /^__.*__$/.test(value)) {
    block(`${label} is not a Firestore-safe path segment.`, 'invalid-path-segment');
  }
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength > 1500 || new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== value) {
    block(`${label} is not a valid Firestore path segment.`, 'invalid-path-segment');
  }
}

function assertIdentity(ownerId, collection, id) {
  assertPathSegment(ownerId, 'ownerId');
  if (!collectionSet.has(collection)) block('Unsupported Firestore record collection.', 'invalid-identity');
  assertPathSegment(id, 'record id');
}

function expectedPath(ownerId, collection, id) {
  assertIdentity(ownerId, collection, id);
  return `/users/${ownerId}/records/${collection}/items/${id}`;
}

function assertServerTimestampToken(token) {
  if (token === undefined || token === null) {
    block('A server timestamp token is required for Firestore writes.', 'missing-server-timestamp');
  }
}

/** Return the canonical Firestore document path for a planner identity. */
export function recordFirestorePath(ownerId, collection, id) {
  return expectedPath(ownerId, collection, id);
}

/**
 * Translate one logical planner document into the exact rules schema.
 * serverTimestampToken must be the caller-provided Firestore server timestamp
 * sentinel (not a client clock value). Tombstones are encoded as data only;
 * whether rules permit the requested operation is checked by encodeRecordWrite.
 */
export function encodeRecordDocument(document, serverTimestampToken, expectedOwnerId = document?.ownerId) {
  assertServerTimestampToken(serverTimestampToken);
  const logical = validateRecordDocument(document, expectedOwnerId);
  const path = expectedPath(logical.ownerId, logical.collection, logical.id);
  const data = logical.deleted
    ? {
        id: logical.id,
        collection: logical.collection,
        revision: logical.revision,
        deleted: true,
        deletedAt: serverTimestampToken
      }
    : {
        id: logical.id,
        collection: logical.collection,
        revision: logical.revision,
        deleted: false,
        payload: logical.data,
        updatedAt: serverTimestampToken
      };
  return { path, data };
}

/**
 * Translate one planner write, enforcing the operation limits in the rules:
 * creates must begin at revision 1, and an existing tombstone cannot be updated.
 */
export function encodeRecordWrite(write, expectedOwnerId, serverTimestampToken) {
  assertServerTimestampToken(serverTimestampToken);
  assertPathSegment(expectedOwnerId, 'expected ownerId');
  if (!hasExactKeys(write, ['key', 'expected', 'next'])) {
    block('A planner write must contain exactly key, expected, and next.', 'invalid-write');
  }
  const next = validateRecordDocument(write.next, expectedOwnerId);
  const nextKey = recordKey(expectedOwnerId, next.collection, next.id);
  if (write.key !== nextKey) block('Planner write key does not match its document identity.', 'identity-mismatch');

  let operation = 'create';
  if (write.expected === null) {
    if (next.revision !== 1) block('Firestore rules require newly created records to start at revision 1.', 'invalid-revision-transition');
  } else {
    const before = validateRecordDocument(write.expected, expectedOwnerId);
    if (before.collection !== next.collection || before.id !== next.id) {
      block('Planner write changes an immutable record identity.', 'identity-mismatch');
    }
    if (before.deleted) {
      block('Firestore rules do not allow updates after a tombstone has been stored.', 'tombstone-immutable');
    }
    if (next.revision !== before.revision + 1) {
      block('Firestore rules require updates to advance exactly one revision.', 'invalid-revision-transition');
    }
    operation = 'update';
  }

  const encoded = encodeRecordDocument(next, serverTimestampToken, expectedOwnerId);
  return { operation, ...encoded };
}

function validTimestamp(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (!isObject(value)) return false;
  // Firestore Timestamp values expose integral seconds and nanoseconds. Check
  // both their range and toDate(), where present, without relying on an SDK.
  if (Number.isSafeInteger(value.seconds) && Number.isInteger(value.nanoseconds) &&
      value.nanoseconds >= 0 && value.nanoseconds < 1_000_000_000) {
    if (typeof value.toDate === 'function') {
      try { return value.toDate() instanceof Date && Number.isFinite(value.toDate().getTime()); }
      catch { return false; }
    }
    return true;
  }
  return false;
}

/**
 * Decode a Firestore snapshot shaped as { path, data } into a planner document.
 * The full path must match the owner/collection/id fields exactly, stored fields
 * must match the rules schema, and timestamps must be actual valid timestamps.
 */
export function decodeRecordSnapshot(snapshot, expectedOwnerId) {
  assertPathSegment(expectedOwnerId, 'expected ownerId');
  if (!isObject(snapshot) || typeof snapshot.path !== 'string' || !isObject(snapshot.data)) {
    block('A Firestore snapshot must provide a path and plain document data.', 'invalid-snapshot');
  }
  const stored = snapshot.data;
  if (typeof stored.id !== 'string' || typeof stored.collection !== 'string') {
    block('Stored Firestore identity fields are invalid.', 'invalid-snapshot');
  }
  assertIdentity(expectedOwnerId, stored.collection, stored.id);
  const path = expectedPath(expectedOwnerId, stored.collection, stored.id);
  if (snapshot.path !== path) block('Firestore snapshot path does not match its stored identity.', 'identity-mismatch');

  let logical;
  if (stored.deleted === false) {
    if (!hasExactKeys(stored, ['id', 'collection', 'revision', 'deleted', 'payload', 'updatedAt'])) {
      block('Live Firestore record has missing or unexpected fields.', 'invalid-snapshot');
    }
    if (!validTimestamp(stored.updatedAt)) block('Live Firestore updatedAt is not a valid timestamp.', 'invalid-timestamp');
    if (!isObject(stored.payload)) block('Live Firestore payload must be an object.', 'invalid-snapshot');
    logical = {
      schemaVersion: RECORD_SCHEMA_VERSION,
      ownerId: expectedOwnerId,
      collection: stored.collection,
      id: stored.id,
      revision: stored.revision,
      deleted: false,
      data: stored.payload
    };
  } else if (stored.deleted === true) {
    if (!hasExactKeys(stored, ['id', 'collection', 'revision', 'deleted', 'deletedAt'])) {
      block('Tombstone Firestore record has missing or unexpected fields.', 'invalid-snapshot');
    }
    if (!validTimestamp(stored.deletedAt)) block('Tombstone deletedAt is not a valid timestamp.', 'invalid-timestamp');
    logical = {
      schemaVersion: RECORD_SCHEMA_VERSION,
      ownerId: expectedOwnerId,
      collection: stored.collection,
      id: stored.id,
      revision: stored.revision,
      deleted: true,
      data: null
    };
  } else {
    block('Stored Firestore deleted marker must be boolean.', 'invalid-snapshot');
  }
  return validateRecordDocument(logical, expectedOwnerId);
}
