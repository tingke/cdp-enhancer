/**
 * 带脱敏的日志。所有输出都要过这里——日志里出现 token 是最容易犯的错。
 */

const RING_MAX = 500;
const ring = [];

/** 需要抹掉的键名与值特征 */
const SECRET_KEY_RE = /(token|authorization|cookie|secret|password|apikey|api_key)/i;
const BEARER_RE = /(bearer\s+)[A-Za-z0-9._-]+/gi;
const LONG_HEX_RE = /\b[0-9a-f]{32,}\b/gi;

const levelOrder = { debug: 10, info: 20, warn: 30, error: 40 };
let currentLevel = 'info';

export function setLevel(level) {
  if (level in levelOrder) currentLevel = level;
}

export function getLevel() {
  return currentLevel;
}

/** 对任意值做脱敏。递归处理对象与数组，避免整个 payload 被误打出来。 */
export function sanitize(value, depth = 0) {
  if (depth > 6) return '[deep]';
  if (value == null) return value;
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value !== 'object') return value;
  if (value instanceof Error) {
    return { name: value.name, message: sanitizeString(value.message), stack: sanitizeString(value.stack ?? '') };
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitize(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY_RE.test(k) ? '***' : sanitize(v, depth + 1);
  }
  return out;
}

function sanitizeString(s) {
  return String(s)
    .replace(BEARER_RE, '$1***')
    .replace(LONG_HEX_RE, '***')
    .slice(0, 4000);
}

function emit(level, scope, args) {
  if (levelOrder[level] < levelOrder[currentLevel]) return;
  const text = args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(sanitize(a))))
    .join(' ');
  const line = `${new Date().toISOString().slice(11, 23)} ${level.toUpperCase().padEnd(5)} [${scope}] ${sanitizeString(text)}`;
  ring.push({ at: Date.now(), level, scope, text: sanitizeString(text) });
  if (ring.length > RING_MAX) ring.shift();
  const stream = level === 'error' || level === 'warn' ? 'error' : 'log';
  (stream === 'error' ? console.error : console.log)(line);
}

export function createLogger(scope) {
  return {
    debug: (...a) => emit('debug', scope, a),
    info: (...a) => emit('info', scope, a),
    warn: (...a) => emit('warn', scope, a),
    error: (...a) => emit('error', scope, a),
  };
}

/** 给 /api/logs 用 */
export function tail(n = 100) {
  return ring.slice(-Math.max(1, Math.min(n, RING_MAX)));
}

export const log = createLogger('app');
