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
