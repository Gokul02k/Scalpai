/**
 * Server-side client for the Python agents server (`./start.sh agents`).
 *
 * The browser never talks to that server directly: it has no login, and it
 * only accepts a POST that carries a header a foreign web page cannot send.
 * This module adds that header, so the dashboard's own route is the one door.
 *
 * Import only from route handlers.
 */

const GUARD_HEADER = 'X-ScalpAI-Agents';
const READ_TIMEOUT_MS = 2000;
// Start validates keys and spawns a thread; it returns before any model call.
const WRITE_TIMEOUT_MS = 5000;

/**
 * Where the agents server is. Localhost by default, because that is where
 * `./start.sh agents` puts it. On Vercel there is no such process to reach,
 * so it is off unless `AGENTS_URL` names one.
 */
export function agentsUrl() {
  const explicit = process.env.AGENTS_URL?.trim();
  if (explicit) return explicit;
  return process.env.VERCEL ? null : 'http://127.0.0.1:8788';
}

/**
 * Returns `{ status, body }`, or null when the server cannot be reached.
 * Null is the "ask the user to start it" case, so it is kept distinct from an
 * error the server itself reported.
 */
async function call(path, { method = 'GET', body, timeoutMs }) {
  const base = agentsUrl();
  if (!base) return null;
  try {
    const res = await fetch(new URL(path, base), {
      method,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
      headers: method === 'POST'
        ? { 'Content-Type': 'application/json', [GUARD_HEADER]: '1' }
        : undefined,
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined,
    });
    return { status: res.status, body: await res.json() };
  } catch {
    return null;
  }
}

export function agentsState() {
  return call('/state', { timeoutMs: READ_TIMEOUT_MS });
}

export function agentsStart(settings, keys) {
  return call('/start', { method: 'POST', body: { ...settings, keys }, timeoutMs: WRITE_TIMEOUT_MS });
}

export function agentsStop() {
  return call('/stop', { method: 'POST', timeoutMs: WRITE_TIMEOUT_MS });
}
