import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const {
  DEFAULT_LIFETIME,
  parseLifetime,
  metaActivityMs,
  metaTouchIntervalMs,
  isIdleExpired,
  planIdleReap,
} = require('../../skills/browsing/lib/chrome-lifetime.js');

describe('chrome-lifetime: parseLifetime', () => {
  it('defaults to idle:1h when unset or blank', () => {
    assert.deepEqual(parseLifetime(undefined), { mode: 'idle', idleMs: 3_600_000 });
    assert.deepEqual(parseLifetime(''), { mode: 'idle', idleMs: 3_600_000 });
    assert.deepEqual(parseLifetime('   '), { mode: 'idle', idleMs: 3_600_000 });
    assert.equal(DEFAULT_LIFETIME, 'idle:1h');
  });

  it('parses session and persistent modes', () => {
    assert.deepEqual(parseLifetime('session'), { mode: 'session', idleMs: 0 });
    assert.deepEqual(parseLifetime('persistent'), { mode: 'persistent', idleMs: null });
  });

  it('parses idle durations with s/m/h/d units', () => {
    assert.deepEqual(parseLifetime('idle:90s'), { mode: 'idle', idleMs: 90_000 });
    assert.deepEqual(parseLifetime('idle:30m'), { mode: 'idle', idleMs: 1_800_000 });
    assert.deepEqual(parseLifetime('idle:2h'), { mode: 'idle', idleMs: 7_200_000 });
    assert.deepEqual(parseLifetime('idle:1d'), { mode: 'idle', idleMs: 86_400_000 });
    assert.deepEqual(parseLifetime('idle:0s'), { mode: 'idle', idleMs: 0 });
  });

  it('rejects invalid values with an actionable message', () => {
    assert.throws(() => parseLifetime('idle'), /Invalid CHROME_WS_LIFETIME/);
    assert.throws(() => parseLifetime('idle:1w'), /Invalid CHROME_WS_LIFETIME/);
    assert.throws(() => parseLifetime('forever'), /Invalid CHROME_WS_LIFETIME/);
  });
});

describe('chrome-lifetime: activity and expiry', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const hourAgo = new Date(now - 3_600_000).toISOString();
  const twoHoursAgo = new Date(now - 7_200_000).toISOString();

  it('metaActivityMs prefers lastUsedAt, then startedAt, then fallback mtime', () => {
    assert.equal(
      metaActivityMs({ lastUsedAt: hourAgo, startedAt: twoHoursAgo }),
      now - 3_600_000
    );
    assert.equal(metaActivityMs({ startedAt: twoHoursAgo }), now - 7_200_000);
    assert.equal(metaActivityMs({}, now - 1234), now - 1234);
    assert.equal(metaActivityMs({}, null), null);
    assert.equal(metaActivityMs(null, null), null);
  });

  it('metaActivityMs skips a corrupt lastUsedAt and uses startedAt', () => {
    assert.equal(
      metaActivityMs({ lastUsedAt: 'not-a-date', startedAt: twoHoursAgo }),
      now - 7_200_000
    );
  });

  it('metaTouchIntervalMs scales below the idle window', () => {
    assert.equal(metaTouchIntervalMs({ mode: 'idle', idleMs: 3_600_000 }), 60_000);
    assert.equal(metaTouchIntervalMs({ mode: 'idle', idleMs: 60_000 }), 30_000);
    assert.equal(metaTouchIntervalMs({ mode: 'idle', idleMs: 1_000 }), 1_000);
    assert.equal(metaTouchIntervalMs({ mode: 'idle', idleMs: 0 }), 1_000);
    assert.equal(metaTouchIntervalMs({ mode: 'session', idleMs: 0 }), 60_000);
    assert.equal(metaTouchIntervalMs({ mode: 'persistent', idleMs: null }), 60_000);
  });

  it('isIdleExpired is true only at or past the idle threshold', () => {
    assert.equal(isIdleExpired({ startedAt: twoHoursAgo }, now, 3_600_000), true);
    assert.equal(isIdleExpired({ startedAt: hourAgo }, now, 3_600_000), true);
    assert.equal(isIdleExpired({ lastUsedAt: new Date(now - 1000).toISOString() }, now, 3_600_000), false);
  });

  it('isIdleExpired is false when age is unknown', () => {
    assert.equal(isIdleExpired({}, now, 3_600_000), false);
    assert.equal(isIdleExpired(null, now, 3_600_000), false);
  });

  it('isIdleExpired uses fallback mtime when meta has no timestamps', () => {
    assert.equal(isIdleExpired({}, now, 3_600_000, now - 7_200_000), true);
    assert.equal(isIdleExpired({}, now, 3_600_000, now - 60_000), false);
  });
});

describe('chrome-lifetime: planIdleReap', () => {
  const now = Date.parse('2026-12-10T12:00:00.000Z');
  const old = new Date(now - 7_200_000).toISOString();
  const fresh = new Date(now - 60_000).toISOString();

  it('selects idle profiles with no live lock and skips the rest', () => {
    const entries = [
      { profileName: 'superpowers-chrome-2', meta: { startedAt: old } },
      { profileName: 'superpowers-chrome-3', meta: { startedAt: fresh } },
      { profileName: 'superpowers-chrome-4', meta: { startedAt: old } },
      { profileName: 'superpowers-chrome-5', meta: {} },
    ];
    const locked = new Set(['superpowers-chrome-4']);
    const plan = planIdleReap({
      entries,
      nowMs: now,
      idleMs: 3_600_000,
      isLocked: (name) => locked.has(name),
    });
    assert.deepEqual(plan, ['superpowers-chrome-2']);
  });

  it('returns an empty plan when nothing is idle', () => {
    const plan = planIdleReap({
      entries: [{ profileName: 'p', meta: { startedAt: fresh } }],
      nowMs: now,
      idleMs: 3_600_000,
      isLocked: () => false,
    });
    assert.deepEqual(plan, []);
  });
});