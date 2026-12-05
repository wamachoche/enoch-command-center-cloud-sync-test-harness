// Fail-closed guard for the isolated cloud-sync candidate.
// Only the dedicated test Firebase project may be used, and only when explicitly
// marked staging. Production and unknown project IDs are never accepted here.
export const SAFE_STAGING_PROJECT_ID = 'enoch-command-center-test-2';

const isNonPlaceholder = value => typeof value === 'string'
  && value.trim().length > 0
  && !/^(?:paste_|your_|replace|placeholder|undefined|null|demo)/i.test(value.trim());

export function stagingConfigBlockReason(config) {
  if (!config || typeof config !== 'object') return 'Firebase config is missing.';
  if (config.deploymentMode !== 'staging') return 'Cloud sync is locked unless deploymentMode is staging.';
  if (config.projectId !== SAFE_STAGING_PROJECT_ID) return 'Cloud sync is locked to the dedicated test project.';
  if (config.authDomain !== `${SAFE_STAGING_PROJECT_ID}.firebaseapp.com`) return 'Firebase auth domain does not match the approved test project.';
  if (!isNonPlaceholder(config.apiKey) || !isNonPlaceholder(config.appId)) return 'Firebase test-project credentials are missing or placeholders.';
  return null;
}

// The loader is deliberately invoked only after validation. In the browser this
// is where Firebase SDK modules are dynamically imported; blocked config causes
// no SDK import, initialization, auth, Firestore request, or network activity.
export async function loadFirebaseForStaging(config, loader) {
  const blockedReason = stagingConfigBlockReason(config);
  if (blockedReason) return { allowed: false, blockedReason, sdk: null };
  return { allowed: true, blockedReason: null, sdk: await loader() };
}
