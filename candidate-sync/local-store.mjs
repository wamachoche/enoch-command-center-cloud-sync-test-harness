// Cross-tab localStorage guard. Web Locks serialize every cooperating tab's
// read/check/write sequence; without Web Locks writes fail closed.
import { assertRecordCollections } from './sync-core.mjs';

export class LocalStoreConflict extends Error {
  constructor(message = 'Local data changed in another tab. Writes are paused to protect both copies.') {
    super(message); this.name = 'LocalStoreConflict'; this.code = 'local-conflict';
  }
}

export function createLocalStoreGuard({ storage, key, locks = globalThis.navigator?.locks, onBlocked = () => {} }) {
  let raw = storage.getItem(key);
  let revision = 0;
  let blocked = null;
  let queue = Promise.resolve();
  const lockName = `enoch-command-center:${key}`;
  const token = () => Object.freeze({ raw, revision });
  const block = reason => {
    if (!blocked) { blocked = reason instanceof Error ? reason : new Error(String(reason)); onBlocked(blocked); }
    return blocked;
  };
  const assertFresh = expected => {
    if (blocked) throw blocked;
    if (expected && (expected.raw !== raw || expected.revision !== revision)) throw block(new LocalStoreConflict());
    let observed;
    try { observed = storage.getItem(key); }
    catch (error) { throw block(new Error(`Saved data could not be checked (${error.message}); writes are paused for recovery.`)); }
    if (observed !== raw) throw block(new LocalStoreConflict());
  };
  const exclusive = async (expected, action) => {
    if (!locks?.request) throw block(new Error('Safe cross-tab writes are unavailable in this browser (Web Locks API required).'));
    try {
      return await locks.request(lockName, { mode: 'exclusive' }, async () => {
        assertFresh(expected);
        const api = {
          get raw() { return raw; },
          assertUnchanged() { assertFresh(); },
          write(data) {
            assertFresh();
            let next;
            try { next = JSON.stringify(data); }
            catch (error) { throw block(new Error(`Data could not be serialized (${error.message}); writes are paused for recovery.`)); }
            try { storage.setItem(key, next); }
            catch (error) {
              const detail = error?.name === 'QuotaExceededError' ? 'Browser storage is full.' : `Browser storage write failed (${error.message}).`;
              throw block(new Error(`${detail} Your current saved copy was kept; download the session recovery copy before continuing.`));
            }
            raw = next; revision++;
            return token();
          }
        };
        return action(api);
      });
    } catch (error) {
      if (error instanceof LocalStoreConflict || error?.code === 'local-conflict') throw error;
      throw error;
    }
  };
  function save(data) {
    const job = queue.then(() => exclusive(null, api => api.write(data)));
    queue = job.catch(() => {});
    return job;
  }
  return {
    get raw() { return raw; }, get blocked() { return blocked; }, capture: token,
    block,
    observeExternal(value) { if (value !== raw) block(new LocalStoreConflict()); },
    save,
    // Serialize first-sync/import critical sections behind this tab's queued saves
    // so a delayed earlier snapshot cannot overwrite a later explicit replacement.
    withExclusive(expected, action) {
      const job = queue.then(() => exclusive(expected, action));
      queue = job.catch(() => {});
      return job;
    }
  };
}

export function parseStoredData(raw, defaults, arrays = ['tasks','jobs','projects','portfolio','trades','money','activity']) {
  if (raw == null) return { data: structuredClone(defaults), corrupt: false, error: null };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Saved value is not an object.');
    for (const field of arrays) if (parsed[field] !== undefined && !Array.isArray(parsed[field])) throw new Error(`Saved field “${field}” is not a list.`);
    assertRecordCollections(parsed, arrays, 'Saved');
    if (parsed.settings !== undefined && (!parsed.settings || typeof parsed.settings !== 'object' || Array.isArray(parsed.settings))) throw new Error('Saved settings are malformed.');
    return { data: { ...structuredClone(defaults), ...parsed }, corrupt: false, error: null };
  } catch (error) {
    return { data: structuredClone(defaults), corrupt: true, error };
  }
}
