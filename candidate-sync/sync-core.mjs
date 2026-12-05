// Pure sync safeguards shared by the browser integration and Node tests.
export const MAX_SYNC_BYTES = 850 * 1024;
export const ARRAY_FIELDS = ['tasks', 'jobs', 'projects', 'portfolio', 'trades', 'money', 'activity'];
import { tombstoneConflicts, validateTombstones } from './sync-deletions.mjs';

export const DEFAULTS = { tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [], settings: { theme: 'dark' }, syncTombstones: [] };
export function clone(value) { return JSON.parse(JSON.stringify(value)); }
// Collection rows are consumed as records throughout the dashboard. Keep
// schema validation intentionally shallow so older/sparse record shapes remain
// valid, but never pass primitives, null, or nested arrays through to renderers.
export function assertRecordCollections(data, fields = ARRAY_FIELDS, source = 'Data') {
  for (const key of fields) {
    if (!Array.isArray(data[key])) continue;
    const badIndex = data[key].findIndex(row => row === null || typeof row !== 'object' || Array.isArray(row));
    if (badIndex !== -1) throw new Error(`${source} field “${key}” contains a non-object record at index ${badIndex}.`);
  }
}
export function normalize(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Cloud data is not a data object.');
  const out = { ...clone(DEFAULTS), ...data };
  for (const key of ARRAY_FIELDS) if (!Array.isArray(out[key])) throw new Error(`Cloud field “${key}” is not a list.`);
  assertRecordCollections(out, ARRAY_FIELDS, 'Cloud');
  if (!out.settings || typeof out.settings !== 'object' || Array.isArray(out.settings)) out.settings = { theme: 'dark' };
  out.syncTombstones = validateTombstones(out);
  return out;
}
export function hasEntries(data) { return ARRAY_FIELDS.some(k => Array.isArray(data[k]) && data[k].length > 0); }
export function countEntries(data) { return ARRAY_FIELDS.reduce((n, k) => n + (Array.isArray(data[k]) ? data[k].length : 0), 0); }
export function jsonEqual(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
export function safeSize(data) {
  const bytes = new TextEncoder().encode(JSON.stringify(data)).byteLength;
  if (bytes > MAX_SYNC_BYTES) throw new Error(`Data is ${Math.ceil(bytes / 1024)} KiB; cloud sync is limited to 850 KiB per dashboard snapshot.`);
  return bytes;
}
export function assertExpectedRevision(actual, expected) {
  if (actual !== expected) {
    const err = new Error(`Revision changed from ${expected} to ${actual}.`);
    err.code = 'revision-conflict';
    throw err;
  }
}
export function mergeData(localInput, remoteInput) {
  const local = normalize(localInput), remote = normalize(remoteInput), out = { ...remote, ...local }, conflicts = [];
  out.syncTombstones = [...local.syncTombstones, ...remote.syncTombstones];
  conflicts.push(...tombstoneConflicts(local, remote));
  for (const k of new Set([...ARRAY_FIELDS, ...Object.keys(local), ...Object.keys(remote)])) {
    if (!Array.isArray(local[k]) || !Array.isArray(remote[k])) continue;
    const merged = new Map();
    const seenRemote = new Set(), seenLocal = new Set();
    for (const row of remote[k]) {
      const key = row && row.id != null ? String(row.id) : JSON.stringify(row);
      if (seenRemote.has(key)) conflicts.push(`${k}:${key}:duplicate-cloud`);
      seenRemote.add(key);
      merged.set(key, row);
    }
    for (const row of local[k]) {
      const key = row && row.id != null ? String(row.id) : JSON.stringify(row);
      if (seenLocal.has(key)) conflicts.push(`${k}:${key}:duplicate-local`);
      seenLocal.add(key);
      if (merged.has(key) && !jsonEqual(merged.get(key), row)) conflicts.push(`${k}:${key}`);
      else merged.set(key, row);
    }
    out[k] = [...merged.values()];
  }
  return { data: normalize(out), conflicts };
}
