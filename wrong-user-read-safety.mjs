export const OWNER_EMAIL = 'enochmuuo691@gmail.com';
export const OWNER_UID = 'ooh6ilmxWDPLsNHg5bNW8mkEyei2';
export const WRONG_USER_APP_NAME = 'cc-wrong-user-read-only-enoch-command-center-test-2';

export function classifyAlternateUser(user) {
  if (!user || typeof user !== 'object') return 'incomplete';

  let email;
  let providers;
  let verified;
  try {
    email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
    providers = user.providerData;
    verified = user.emailVerified;
  } catch {
    return 'unknown';
  }

  if (!email) return 'incomplete';
  if (email === OWNER_EMAIL.toLowerCase()) return 'owner';

  if (!Array.isArray(providers) || providers.length === 0) return 'incomplete';
  if (!providers.some(provider => provider && provider.providerId === 'google.com')) {
    return providers.every(provider => provider && typeof provider.providerId === 'string' && provider.providerId)
      ? 'not-google'
      : 'unknown';
  }
  if (verified === false) return 'unverified';
  if (verified !== true) return 'incomplete';
  return 'alternate';
}

export function isEligibleAlternateUser(user) {
  return classifyAlternateUser(user) === 'alternate';
}

export function classifyReadOutcome(snapshot, error) {
  if (error) return error.code === 'permission-denied' ? 'PASS' : 'INCONCLUSIVE';
  return snapshot ? 'FAIL' : 'INCONCLUSIVE';
}

const SAFE_EXCEPTION_CLASSES = new Set([
  'Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError',
  'URIError', 'EvalError', 'AggregateError', 'DOMException', 'FirebaseError',
  'NetworkError', 'AbortError', 'NotAllowedError', 'SecurityError'
]);

// Emit only a narrowly validated Firebase Auth code or a known exception class.
// Never expose error messages, account/provider details, tokens, or arbitrary codes.
export function safeSignInDiagnostic(error) {
  try {
    const code = typeof error?.code === 'string' ? error.code : '';
    if (/^auth\/[a-z0-9-]{1,64}$/.test(code)) {
      return `Firebase Auth error (${code}). No document was read; nothing was changed.`;
    }
    const name = typeof error?.name === 'string' ? error.name : '';
    const exceptionClass = SAFE_EXCEPTION_CLASSES.has(name) ? name : 'unknown';
    return `Sign-in did not complete. Non-auth exception class: ${exceptionClass}. No document was read; nothing was changed.`;
  } catch {
    return 'Sign-in did not complete. Diagnostic unavailable. No document was read; nothing was changed.';
  }
}
