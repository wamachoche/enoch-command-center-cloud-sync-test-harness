import { normalize } from './sync-core.mjs';
import { filterDeletedRecords } from './sync-deletions.mjs';

// Validate remote content before creating a backup or mutating the local copy.
// The caller supplies its existing guarded backup/apply operations.
export async function restoreCloudDataSafely({ remoteData, localData, backup, assertFresh = () => true, apply }) {
  const safeData = filterDeletedRecords(normalize(remoteData));
  backup(localData);
  if (!assertFresh()) return false;
  await apply(safeData);
  return true;
}
