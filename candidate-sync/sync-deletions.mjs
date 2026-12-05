// Tombstones keep an explicitly deleted record from returning in a later sync.
// Merge treats a tombstone-versus-live-record disagreement as a conflict; it
// never silently decides which copy is authoritative.
export const DELETION_COLLECTIONS = ['tasks', 'jobs', 'projects', 'portfolio', 'trades', 'money', 'activity'];
const TOMBSTONE_FIELD = 'syncTombstones';

function normalizeTombstones(value) {
  if (!Array.isArray(value)) throw new Error('Sync deletion history is malformed; sync is blocked.');
  const seen = new Set();
  const out = [];
  for (const row of value) {
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        !DELETION_COLLECTIONS.includes(row.collection) || typeof row.id !== 'string' || !row.id.length) {
      throw new Error('Sync deletion history contains an invalid tombstone; sync is blocked.');
    }
    const key = `${row.collection}\u0000${row.id}`;
    if (!seen.has(key)) { seen.add(key); out.push({ collection: row.collection, id: row.id }); }
  }
  return out.sort((a, b) => a.collection.localeCompare(b.collection) || a.id.localeCompare(b.id));
}

export function validateTombstones(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Data is not an object.');
  return normalizeTombstones(data[TOMBSTONE_FIELD] ?? []);
}

export function filterDeletedRecords(data) {
  const tombstones = validateTombstones(data);
  const deleted = new Set(tombstones.map(row => `${row.collection}\u0000${row.id}`));
  const out = { ...data, [TOMBSTONE_FIELD]: tombstones };
  for (const collection of DELETION_COLLECTIONS) {
    if (!Array.isArray(out[collection])) throw new Error(`Data field “${collection}” is not a list.`);
    out[collection] = out[collection].filter(row =>
      !(row && row.id != null && deleted.has(`${collection}\u0000${String(row.id)}`)));
  }
  return out;
}

// A full-snapshot replacement must not discard deletion history already
// accepted by another copy. Carry forward both histories and make a stale
// live row with a deleted ID stay deleted.
export function retainDeletionHistory(nextInput, previousInput) {
  const next = filterDeletedRecords(nextInput);
  if (previousInput == null) return next;
  const previous = filterDeletedRecords(previousInput);
  return filterDeletedRecords({
    ...next,
    syncTombstones: normalizeTombstones([
      ...next.syncTombstones,
      ...previous.syncTombstones
    ])
  });
}

// Compare the last saved local copy with the next one while it is still under
// the caller's local-storage lock. Missing IDs on a removed row are ambiguous,
// so refuse the save/sync rather than recording an incomplete deletion.
export function trackDeletedRecords(previousInput, nextInput) {
  if (!nextInput || typeof nextInput !== 'object' || Array.isArray(nextInput)) throw new Error('New local data is malformed.');
  const next = { ...nextInput };
  const tombstones = normalizeTombstones(next[TOMBSTONE_FIELD] ?? []);
  const previous = previousInput == null ? null : previousInput;
  if (previous != null && (!previous || typeof previous !== 'object' || Array.isArray(previous))) {
    throw new Error('Previous local data is malformed; deletion history cannot be trusted.');
  }
  if (previous) {
    tombstones.push(...normalizeTombstones(previous[TOMBSTONE_FIELD] ?? []));
    for (const collection of DELETION_COLLECTIONS) {
      const oldRows = previous[collection] ?? [];
      const newRows = next[collection] ?? [];
      if (!Array.isArray(oldRows) || !Array.isArray(newRows)) throw new Error(`Data field “${collection}” is not a list.`);
      const kept = new Set(newRows.filter(row => row && row.id != null).map(row => String(row.id)));
      const seenOld = new Set();
      for (const row of oldRows) {
        if (!row || row.id == null) {
          // Rows without stable IDs cannot be safely tombstoned if removed.
          if (!newRows.includes(row)) throw new Error(`A removed ${collection} record has no stable ID; sync is blocked.`);
          continue;
        }
        const id = String(row.id);
        if (seenOld.has(id)) throw new Error(`Duplicate ${collection} record ID prevents safe deletion tracking.`);
        seenOld.add(id);
        if (!kept.has(id)) tombstones.push({ collection, id });
      }
    }
  }
  next[TOMBSTONE_FIELD] = normalizeTombstones(tombstones);
  return filterDeletedRecords(next);
}

// Exposed for pure tests and future reconciliation only. A tombstone that
// competes with a live record is a conflict, not an automatic deletion/restore.
export function tombstoneConflicts(local, remote) {
  const tombstones = normalizeTombstones([
    ...validateTombstones(local), ...validateTombstones(remote)
  ]);
  const conflicts = [];
  for (const { collection, id } of tombstones) {
    const present = [local, remote].some(data => Array.isArray(data[collection]) &&
      data[collection].some(row => row && row.id != null && String(row.id) === id));
    if (present) conflicts.push(`${collection}:${id}:deleted-vs-present`);
  }
  return conflicts;
}
