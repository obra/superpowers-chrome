'use strict';

/**
 * Chrome lifetime policy.
 *
 * Controls what happens to a Chrome instance after the MCP session that
 * started (or adopted) it goes away:
 *
 *   session     — kill Chrome when the MCP exits.
 *   idle:<dur>  — leave Chrome running for reconnect, but reap it once it has
 *                 been idle for <dur>. Default: idle:1h.
 *   persistent  — never reap; reconnect forever.
 *
 * Durations are an integer plus a unit: s, m, h, or d (e.g. idle:30m).
 */

const DEFAULT_LIFETIME = 'idle:1h';

const UNIT_MS = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseLifetime(raw) {
  const value = (raw === undefined || raw === null || String(raw).trim() === '')
    ? DEFAULT_LIFETIME
    : String(raw).trim();

  if (value === 'session') return { mode: 'session', idleMs: 0 };
  if (value === 'persistent') return { mode: 'persistent', idleMs: null };

  const match = /^idle:(\d+)([smhd])$/.exec(value);
  if (!match) {
    throw new Error(
      `Invalid CHROME_WS_LIFETIME '${value}'. ` +
      `Use 'session', 'persistent', or 'idle:<N>[s|m|h|d]' (default ${DEFAULT_LIFETIME}).`
    );
  }

  return { mode: 'idle', idleMs: Number(match[1]) * UNIT_MS[match[2]] };
}

// Most recent evidence of use for a meta.json entry. lastUsedAt is refreshed
// on reconnect; startedAt covers browsers that have not been reconnected to
// yet. The caller may supply the meta file's mtime for entries written by
// older versions that recorded neither timestamp.
function metaActivityMs(meta, fallbackMtimeMs = null) {
  const raw = meta && (meta.lastUsedAt || meta.startedAt);
  const parsed = raw ? Date.parse(raw) : NaN;
  if (Number.isFinite(parsed)) return parsed;
  return Number.isFinite(fallbackMtimeMs) ? fallbackMtimeMs : null;
}

function isIdleExpired(meta, nowMs, idleMs, fallbackMtimeMs = null) {
  if (!Number.isFinite(idleMs) || idleMs < 0) return false;
  const lastActivity = metaActivityMs(meta, fallbackMtimeMs);
  if (lastActivity === null) return false;
  return nowMs - lastActivity >= idleMs;
}

// Pure reaper planning. entries: [{ profileName, meta, mtimeMs }]. Returns the
// profile names whose Chrome should be reaped: idle past the threshold and
// not held by a live MCP (isLocked).
function planIdleReap({ entries, nowMs, idleMs, isLocked }) {
  return entries
    .filter((entry) => entry && entry.profileName && !isLocked(entry.profileName))
    .filter((entry) => isIdleExpired(entry.meta, nowMs, idleMs, entry.mtimeMs))
    .map((entry) => entry.profileName);
}

module.exports = {
  DEFAULT_LIFETIME,
  parseLifetime,
  metaActivityMs,
  isIdleExpired,
  planIdleReap,
};