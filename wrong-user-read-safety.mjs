export const OWNER_EMAIL = 'enochmuuo691@gmail.com';
export const OWNER_UID = 'ooh6ilmxWDPLsNHg5bNW8mkEyei2';
export const WRONG_USER_APP_NAME = 'cc-wrong-user-read-only-enoch-command-center-test-2';

export function isEligibleAlternateUser(user) {
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  return Boolean(user && email && email !== OWNER_EMAIL.toLowerCase() && user.emailVerified === true);
}

export function classifyReadOutcome(snapshot, error) {
  if (error) return error.code === 'permission-denied' ? 'PASS' : 'INCONCLUSIVE';
  return snapshot ? 'FAIL' : 'INCONCLUSIVE';
}
