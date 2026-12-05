// Small, dependency-free queue primitives shared with race tests.
let backupSequence = 0;

export function createUniqueBackupKey(storage, storageKey, suffix, now = () => new Date(), random = () =>
  globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)) {
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  let key;
  do {
    backupSequence += 1;
    key = `${storageKey}::backup::${suffix}::${stamp}::${backupSequence}::${random()}`;
  } while (storage.getItem(key) !== null);
  return key;
}

export function createVersionGuard(getVersion) {
  return {
    capture: () => getVersion(),
    isCurrent: version => getVersion() === version,
    runIfCurrent(version, action) {
      if (getVersion() !== version) return false;
      action();
      return true;
    }
  };
}

export function createWriteQueue({ canWrite, write, onSuccess, onFailure, onSettled }) {
  let tail = Promise.resolve();
  return {
    enqueue(data, version) {
      const job = tail.then(async () => {
        if (!canWrite()) return;
        try {
          await write(data, version);
          await onSuccess(data, version);
        } catch (error) {
          await onFailure(error, data, version);
        } finally {
          await onSettled();
        }
      });
      // Keep later jobs runnable even if a callback itself unexpectedly fails.
      tail = job.catch(async error => { await onFailure(error, data, version); });
      return tail;
    },
    idle() { return tail; }
  };
}

function stableStringify(value) {
  const sortKeys = item => {
    if (Array.isArray(item)) return item.map(sortKeys);
    if (item && typeof item === 'object') {
      // A null-prototype accumulator preserves JSON's own "__proto__" key as
      // ordinary data instead of invoking Object.prototype's legacy setter.
      return Object.keys(item).sort().reduce((out, key) => { out[key] = sortKeys(item[key]); return out; }, Object.create(null));
    }
    return item;
  };
  return JSON.stringify(sortKeys(value));
}

function sameData(a, b) { return stableStringify(a) === stableStringify(b); }

export function matchesPendingWrite(revision, data, pending) {
  return Boolean(pending && revision === pending.revision && sameData(data, pending.data));
}

export function hasNewerRemote(remote, writtenRevision, writtenData) {
  return Boolean(remote && (remote.revision > writtenRevision ||
    (remote.revision === writtenRevision && !sameData(remote.data, writtenData))));
}

// Missing documents are actionable only after Firestore confirms the server
// state. A cache miss or a local pending delete is not evidence of deletion.
export function isServerConfirmedAbsence(snapshot) {
  return Boolean(snapshot && !snapshot.exists() &&
    snapshot.metadata?.fromCache === false &&
    snapshot.metadata?.hasPendingWrites === false);
}
