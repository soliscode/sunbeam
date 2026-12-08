export const REDACTED = '«redacted»';

const SECRET_KEY = /token|key|secret|password|passwd|authorization|cookie|credential/i;

/** Keys whose names contain "key" but are protocol identifiers, not secrets. */
const NOT_SECRET = new Set(['idempotencyKey', 'sessionUpdate', 'groupId', 'configId']);

function isSecretKey(key: string): boolean {
  return !NOT_SECRET.has(key) && SECRET_KEY.test(key);
}

/** Redacts every value of an `env` container: `{NAME: value}` maps and `[{name, value}]` arrays. */
function redactEnv(env: unknown): unknown {
  if (Array.isArray(env)) {
    return env.map((e) =>
      e && typeof e === 'object'
        ? { ...(e as Record<string, unknown>), value: REDACTED }
        : REDACTED,
    );
  }
  if (env && typeof env === 'object') {
    return Object.fromEntries(Object.keys(env).map((k) => [k, REDACTED]));
  }
  return env === undefined || env === null ? env : REDACTED;
}

/**
 * Returns a deep copy with secret-looking values and all `env` values (and HTTP `headers` values)
 * replaced by a marker. Never mutates the input.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 64) return '…';
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'env' || k === 'headers') out[k] = redactEnv(v);
    else if (isSecretKey(k) && v !== null && v !== undefined) out[k] = REDACTED;
    else out[k] = redact(v, depth + 1);
  }
  return out;
}

const SECRET_ASSIGNMENT =
  /\b([A-Za-z0-9_-]*(?:token|key|secret|password|passwd|authorization|cookie|credential)[A-Za-z0-9_-]*)(\s*[=:]\s*|"\s*:\s*")(Bearer\s+)?[^\s"',;)\]}]+/gi;

/** Redacts `name=value` / `name: value` / `"name": "value"` secrets in free text such as agent stderr. */
export function redactText(text: string): string {
  return text.replace(
    SECRET_ASSIGNMENT,
    (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`,
  );
}
