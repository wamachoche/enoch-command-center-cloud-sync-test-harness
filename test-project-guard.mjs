export const TEST_PROJECT_ID = 'enoch-command-center-test-2';
const TEST_AUTH_DOMAIN = `${TEST_PROJECT_ID}.firebaseapp.com`;

export function validateTestFirebaseConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Missing test Firebase config.');
  if (config.projectId !== TEST_PROJECT_ID) throw new Error(`Blocked Firebase project; only ${TEST_PROJECT_ID} is allowed.`);
  if (config.authDomain !== TEST_AUTH_DOMAIN) throw new Error(`Blocked auth domain; only ${TEST_AUTH_DOMAIN} is allowed.`);
  for (const key of ['apiKey', 'appId']) {
    if (typeof config[key] !== 'string' || !config[key].trim() || /^(PASTE_|YOUR_|REPLACE_)/i.test(config[key].trim())) {
      throw new Error(`Test Firebase ${key} is not configured.`);
    }
  }
  return Object.freeze({ apiKey: config.apiKey.trim(), authDomain: config.authDomain, projectId: config.projectId, appId: config.appId.trim() });
}
