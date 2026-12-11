import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Several tests here run killChrome/startChrome against the REAL meta/lock
// helpers with the real default profile name — without this, they delete
// ~/.cache (or ~/Library/Caches) meta.json for the user's live MCP sessions.
// getXdgCacheHome() reads this env var at call time, so setting it up front
// isolates every profile-meta and lock path this process touches.
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), 'chrome-process-test-'));

// This file deliberately creates hundreds of sessions to exercise lifecycle
// paths. Each attaches process-level exit/signal handlers, so the default
// 10-listener warning is expected noise here, not a leak.
process.setMaxListeners(0);

const require = createRequire(import.meta.url);
const { attachChromeProcess } = require('../../skills/browsing/lib/chrome-process.js');
const { PROCESS_INSPECTION_FAILED } = require('../../skills/browsing/lib/chrome-launcher-helpers.js');

function setup() {
  const state = {
    hostOverride: {
      getHost: () => '127.0.0.1',
      getPort: () => 9222,
    },
    activePort: 9222,
    chromeHeadless: true,
    chromeProcess: null,
    chromeProfileName: 'superpowers-chrome',
    chromeUserDataDir: null,
  };
  const chromeHttp = async () => ({});
  const getTabs = async () => [];
  const newTab = async () => ({});
  return { ...attachChromeProcess({ state, chromeHttp, getTabs, newTab }), state };
}

describe('chrome-process', () => {

  it('getActivePort returns state.activePort', () => {
    const { getActivePort, state } = setup();
    state.activePort = 9333;
    assert.equal(getActivePort(), 9333);
  });

  it('getProfileName returns state.chromeProfileName', () => {
    const { getProfileName, state } = setup();
    state.chromeProfileName = 'custom';
    assert.equal(getProfileName(), 'custom');
  });

  it('setProfileName validates the name and updates state', () => {
    const { setProfileName, state } = setup();
    setProfileName('valid-name_2');
    assert.equal(state.chromeProfileName, 'valid-name_2');
    // chromeUserDataDir reset so next startChrome re-derives it.
    assert.equal(state.chromeUserDataDir, null);
  });

  it('setProfileName throws on invalid characters', () => {
    const { setProfileName } = setup();
    assert.throws(() => setProfileName('foo/bar'), /Invalid profile name/);
    assert.throws(() => setProfileName('../etc'), /Invalid profile name/);
  });

  it('setProfileName throws if chrome is running', () => {
    const { setProfileName, state } = setup();
    state.chromeProcess = { pid: 1234 };
    assert.throws(() => setProfileName('new'), /Cannot change profile while Chrome is running/);
  });

  it('getChromePid returns null when no process, pid when running', () => {
    const { getChromePid, state } = setup();
    assert.equal(getChromePid(), null);
    state.chromeProcess = { pid: 5678 };
    assert.equal(getChromePid(), 5678);
  });

  it('getBrowserMode reflects state', async () => {
    const { getBrowserMode, state } = setup();
    state.chromeHeadless = false;
    state.chromeProcess = { pid: 9999 };
    state.activePort = 9444;
    const mode = await getBrowserMode();
    assert.equal(mode.headless, false);
    assert.equal(mode.mode, 'headed');
    assert.equal(mode.running, true);
    assert.equal(mode.pid, 9999);
    assert.equal(mode.port, 9444);
  });
});

describe('chrome-process: shutdown closes bridge before SIGTERM', () => {
  function setupWithMockKill() {
    const events = [];
    const dead = new Set();
    const mockKill = (pid, sig) => {
      events.push('kill:' + sig);
      if (sig === 'SIGTERM' || sig === 'SIGKILL') dead.add(pid);
      if (sig === 0 && dead.has(pid)) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
    };

    const state = {
      hostOverride: {
        getHost: () => '127.0.0.1',
        getPort: () => 9222,
      },
      activePort: 9222,
      chromeHeadless: true,
      chromeProcess: { pid: 1234 },
      chromeProfileName: 'superpowers-chrome',
      chromeUserDataDir: null,
    };
    const chromeHttp = async () => ({});
    const getTabs = async () => [];
    const newTab = async () => ({});

    return { state, events, mockKill, chromeHttp, getTabs, newTab };
  }

  it('calls browserSession.close() before sending SIGTERM to Chrome', async () => {
    const { state, events, mockKill, chromeHttp, getTabs, newTab } = setupWithMockKill();

    state.browserSession = {
      close: async () => { events.push('bridge-close'); },
    };

    const originalKill = process.kill;
    process.kill = mockKill;
    try {
      const { killChrome } = attachChromeProcess({ state, chromeHttp, getTabs, newTab });
      await killChrome();
    } finally {
      process.kill = originalKill;
    }

    assert.ok(events.includes('bridge-close'), 'bridge-close should be recorded');
    assert.ok(events.includes('kill:SIGTERM'), 'kill:SIGTERM should be recorded');
    assert.ok(
      events.indexOf('bridge-close') < events.indexOf('kill:SIGTERM'),
      `bridge-close (${events.indexOf('bridge-close')}) must precede kill:SIGTERM (${events.indexOf('kill:SIGTERM')})`
    );
  });

  it('does not hang if browserSession.close() never resolves; falls back to kill after timeout', async () => {
    const { state, events, mockKill, chromeHttp, getTabs, newTab } = setupWithMockKill();

    state.browserSession = {
      close: () => new Promise(() => {}), // never resolves
    };

    const originalKill = process.kill;
    process.kill = mockKill;
    const start = Date.now();
    try {
      const { killChrome } = attachChromeProcess({ state, chromeHttp, getTabs, newTab });
      await killChrome();
    } finally {
      process.kill = originalKill;
    }
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 2000, `should not hang waiting for close (took ${elapsed}ms)`);
    assert.ok(events.includes('kill:SIGTERM'), 'kill:SIGTERM should be recorded even when close hangs');
  });

  it('proceeds normally when browserSession is absent', async () => {
    const { state, events, mockKill, chromeHttp, getTabs, newTab } = setupWithMockKill();
    // No browserSession on state

    const originalKill = process.kill;
    process.kill = mockKill;
    try {
      const { killChrome } = attachChromeProcess({ state, chromeHttp, getTabs, newTab });
      await killChrome();
    } finally {
      process.kill = originalKill;
    }

    assert.ok(events.includes('kill:SIGTERM'), 'kill:SIGTERM should be recorded');
  });
});

describe('chrome-process: killChrome calls state.resetBridge()', () => {
  it('invokes state.resetBridge() after closing the bridge and sending SIGTERM', async () => {
    const events = [];
    const state = {
      hostOverride: {
        getHost: () => '127.0.0.1',
        getPort: () => 9222,
      },
      activePort: 9222,
      chromeHeadless: true,
      chromeProcess: { pid: 1234 },
      chromeProfileName: 'superpowers-chrome',
      chromeUserDataDir: null,
      browserSession: {
        close: async () => { events.push('bridge-close'); },
      },
      resetBridge: () => { events.push('reset-bridge'); },
    };

    const originalKill = process.kill;
    process.kill = (_pid, sig) => { events.push('kill:' + sig); };
    try {
      const { killChrome } = attachChromeProcess({
        state,
        chromeHttp: async () => ({}),
        getTabs: async () => [],
        newTab: async () => ({}),
      });
      await killChrome();
    } finally {
      process.kill = originalKill;
    }

    assert.ok(events.includes('reset-bridge'), 'resetBridge was called');
    // resetBridge must happen after the kill, not before
    assert.ok(
      events.indexOf('kill:SIGTERM') < events.indexOf('reset-bridge'),
      `kill:SIGTERM (${events.indexOf('kill:SIGTERM')}) must precede reset-bridge (${events.indexOf('reset-bridge')})`
    );
  });

  it('calls state.resetBridge() even when there is no process to kill', async () => {
    const events = [];
    const state = {
      hostOverride: {
        getHost: () => '127.0.0.1',
        getPort: () => 9222,
      },
      activePort: 9222,
      chromeHeadless: true,
      chromeProcess: null, // nothing to kill
      chromeProfileName: 'superpowers-chrome',
      chromeUserDataDir: null,
      resetBridge: () => { events.push('reset-bridge'); },
    };

    const { killChrome } = attachChromeProcess({
      state,
      chromeHttp: async () => ({}),
      getTabs: async () => [],
      newTab: async () => ({}),
    });
    await killChrome();

    assert.ok(events.includes('reset-bridge'), 'resetBridge called even with no process');
  });
});

// ---------------------------------------------------------------------------
// Bug-fix regression tests
// ---------------------------------------------------------------------------

const CHROME_PROCESS_PATH = require.resolve('../../skills/browsing/lib/chrome-process.js');

// Build a fake EventEmitter-based proc that can emit 'exit' on demand.
function makeFakeProc({ pid = 99999 } = {}) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.unref = () => {};
  proc._die = () => proc.emit('exit', 1, null);
  return proc;
}

// ---------------------------------------------------------------------------
// Bug 1: failed startChrome must clear the dead chromeProcess handle.
//
// The fix has two parts:
//   a) proc.on('exit') listener that clears state.chromeProcess for owned proc.
//   b) Explicit state.chromeProcess = null in the readiness-timeout error path.
//
// (a) is tested via a direct logic test of the listener's identity guard.
// (b) is tested end-to-end via require.cache injection (Chrome binary must
//     exist on disk; the test self-skips if it doesn't).
// ---------------------------------------------------------------------------

describe('chrome-process: Bug 1a — exit listener clears owned proc, ignores stale procs', () => {
  it('clears state.chromeProcess when the owned proc exits', () => {
    const state = { chromeProcess: null };
    const proc = makeFakeProc({ pid: 1111 });

    state.chromeProcess = proc;
    proc.on('exit', () => {
      if (state.chromeProcess === proc) state.chromeProcess = null;
    });

    proc._die();
    assert.equal(state.chromeProcess, null);
  });

  it('does not clear state.chromeProcess when a later proc replaced the original', () => {
    const state = { chromeProcess: null };
    const proc1 = makeFakeProc({ pid: 1111 });
    const proc2 = makeFakeProc({ pid: 2222 });

    state.chromeProcess = proc1;
    proc1.on('exit', () => {
      if (state.chromeProcess === proc1) state.chromeProcess = null;
    });

    proc1._die();
    // Replace with a new proc.
    state.chromeProcess = proc2;
    // A stale second 'exit' from proc1 must not clobber proc2.
    proc1._die();
    assert.equal(state.chromeProcess, proc2);
  });
});

describe('chrome-process: Bug 1b — startChrome clears chromeProcess on readiness timeout', () => {
  // This test injects fake deps via require.cache so we can control
  // isPortAlive and spawn without a real Chrome binary.
  // It self-skips when Chrome is not installed (binary discovery happens
  // inside the module before spawn is called).

  const HELPERS_PATH = require.resolve('../../skills/browsing/lib/chrome-launcher-helpers.js');

  function withFakeModules(_fakeProc, testFn) {
    const origHelpers = require.cache[HELPERS_PATH];

    const fakeHelpers = {
      readProfileMeta: () => null,
      writeProfileMeta: () => {},
      clearProfileMeta: () => {},
      isPortAlive: async () => false,       // never ready → triggers timeout
      findAvailablePort: async () => 9333,
      findPidOnPort: () => null,
      findOrphanChromeForProfile: () => null,
      buildChromeArgs: () => ['--fake'],
      getChromeProfileDir: () => '/tmp/fake-profile',
      getXdgCacheHome: () => process.env.XDG_CACHE_HOME,
      resolveProfileChrome: () => null,
      isProcessForProfile: () => false,
    };

    require.cache[HELPERS_PATH] = {
      id: HELPERS_PATH, filename: HELPERS_PATH, loaded: true, exports: fakeHelpers,
    };
    delete require.cache[CHROME_PROCESS_PATH];
    const { attachChromeProcess: fresh } = require(CHROME_PROCESS_PATH);

    try {
      return testFn(fresh);
    } finally {
      if (origHelpers) { require.cache[HELPERS_PATH] = origHelpers; }
      else { delete require.cache[HELPERS_PATH]; }
      // Leave chrome-process uncached. The caller restores child_process after
      // this returns; re-requiring here would bind the canonical module to the
      // fake spawn for every later test in the file.
      delete require.cache[CHROME_PROCESS_PATH];
    }
  }

  it('state.chromeProcess is null after startChrome fails to bind port', async () => {
    const { existsSync } = require('fs');
    const { platform } = require('os');
    const chromePaths = {
      darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
      linux: ['/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'],
      win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
    };
    const chromeInstalled =
      (process.env.CHROME_WS_BROWSER && existsSync(process.env.CHROME_WS_BROWSER)) ||
      (chromePaths[platform()] || []).some(p => existsSync(p));
    if (!chromeInstalled) return; // self-skip: binary discovery happens inside module

    const fakeProc = makeFakeProc();

    // Patch child_process.spawn so the module uses our fake proc (no real Chrome).
    const origCp = require.cache['child_process'];
    require.cache['child_process'] = {
      id: 'child_process', filename: 'child_process', loaded: true,
      exports: { spawn: () => fakeProc },
    };

    try {
      await withFakeModules(fakeProc, async (fresh) => {
        const state = {
          hostOverride: { getHost: () => '127.0.0.1', getPort: () => 9222 },
          activePort: 9222,
          chromeHeadless: true,
          chromeProcess: null,
          chromeProfileName: 'test-profile',
          chromeUserDataDir: '/tmp/fake-profile',
        };
        const { startChrome } = fresh({
          state,
          chromeHttp: async () => ({}),
          getTabs: async () => [],
          newTab: async () => ({}),
        });

        await assert.rejects(
          () => startChrome(true, null, null),
          /Chrome did not become ready/
        );
        assert.equal(state.chromeProcess, null, 'dead handle must be cleared after timeout');
      });
    } finally {
      if (origCp) { require.cache['child_process'] = origCp; }
      else { delete require.cache['child_process']; }
    }
  });
});

// ---------------------------------------------------------------------------
// Bug 2: setProfileName must reset activePort so a rotated port from a
// prior failed spawn doesn't carry forward to the next profile's spawn.
// ---------------------------------------------------------------------------

describe('chrome-process: Bug 2 — setProfileName resets activePort to default', () => {
  it('resets state.activePort to CHROME_DEBUG_PORT after a rotated port', () => {
    const { setProfileName, state } = setup();
    state.activePort = 9999; // simulate a rotated port from a prior failed spawn
    setProfileName('another-profile');
    // CHROME_DEBUG_PORT === 9222 (hostOverride.getPort() in setup).
    assert.equal(state.activePort, 9222, 'activePort reset to default after profile switch');
  });

  it('resets activePort regardless of how far it drifted', () => {
    const { setProfileName, state } = setup();
    state.activePort = 54321;
    setProfileName('profile-b');
    assert.equal(state.activePort, 9222);
  });
});

// ---------------------------------------------------------------------------
// Bug 3: restartInMode (showBrowser/hideBrowser) must NOT capture activePort
// before killChrome() resets it; otherwise Chrome relaunches on the wedged port.
// ---------------------------------------------------------------------------

describe('chrome-process: Bug 3 — killChrome resets activePort; restartInMode uses reset value', () => {
  it('killChrome resets state.activePort to CHROME_DEBUG_PORT', async () => {
    const { killChrome, state } = setup();
    state.activePort = 19999; // simulate a wedged / rotated port
    state.chromeProcess = null; // no process → takes the "nothing to kill" path

    const originalKill = process.kill;
    process.kill = () => {};
    try {
      await killChrome();
    } finally {
      process.kill = originalKill;
    }

    assert.equal(state.activePort, 9222, 'killChrome resets activePort to CHROME_DEBUG_PORT');
  });

  it('restartInMode source does not capture savedPort before killChrome', () => {
    // Structural check: the buggy `const savedPort = state.activePort` pattern
    // must not appear in the module source. This prevents regression.
    const moduleSrc = require(CHROME_PROCESS_PATH).attachChromeProcess.toString();
    assert.ok(
      !moduleSrc.includes('savedPort'),
      'savedPort variable must not appear — indicates the pre-kill port capture bug'
    );
  });
});

// ---------------------------------------------------------------------------
// Fix 5: browser_mode symmetry — profileDir always populated even when stopped
// ---------------------------------------------------------------------------

describe('chrome-process: getBrowserMode profileDir symmetry', () => {
  it('reports profileDir from chromeUserDataDir when Chrome is running', async () => {
    const { getBrowserMode, state } = setup();
    state.chromeProcess = { pid: 1111 };
    state.chromeUserDataDir = '/tmp/my-profile';
    const mode = await getBrowserMode();
    assert.equal(mode.profileDir, '/tmp/my-profile');
    assert.equal(mode.running, true);
    assert.equal(mode.pid, 1111);
  });

  it('derives profileDir from profile name when chromeUserDataDir is null (stopped)', async () => {
    const { getBrowserMode, state } = setup();
    state.chromeProcess = null;
    state.chromeUserDataDir = null;
    state.chromeProfileName = 'superpowers-chrome';
    // Probe a port nothing listens on, not the shared default 9222 — a real
    // Chrome from a parallel suite (e.g. the smoke) binds 9222 and made the
    // "stopped" assertion flaky. Port 1 is privileged/unbound.
    state.activePort = 1;
    const mode = await getBrowserMode();
    // Should be a non-null string derived from the profile name, not null
    assert.ok(typeof mode.profileDir === 'string', 'profileDir should be a string even when stopped');
    assert.ok(mode.profileDir.length > 0, 'profileDir should be non-empty');
    assert.equal(mode.running, false);
    assert.equal(mode.pid, null);
  });

  it('reports both profile and profileDir fields when stopped', async () => {
    const { getBrowserMode, state } = setup();
    state.chromeProcess = null;
    state.chromeUserDataDir = null;
    const mode = await getBrowserMode();
    assert.ok('profile' in mode, 'profile field present when stopped');
    assert.ok('profileDir' in mode, 'profileDir field present when stopped');
  });
});

// ---------------------------------------------------------------------------
// Adopted / external Chrome: pid + running come from port probe and meta,
// not just state.chromeProcess. Regression for scenario 14 step 3 — the
// bridge was reporting {pid: null, running: false} whenever Chrome was
// adopted from a prior MCP session even though the CDP worked.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Profile-lock auto-disambiguation. Verifies that two MCP sessions starting
// from the default profile end up on distinct profiles ('superpowers-chrome'
// and 'superpowers-chrome-2'), and that an explicit profile (set_profile or
// CHROME_WS_PROFILE) opts out of disambiguation.
// ---------------------------------------------------------------------------

describe('chrome-process: profile-lock auto-disambiguation', () => {
  // We redirect XDG_CACHE_HOME per-test so lock files don't bleed across
  // tests or between this suite and real local state.
  let tmpRoot;
  let originalXdg;
  let _attachChromeProcess; // re-required to pick up the env-redirected helpers

  function setupForLock() {
    const state = {
      hostOverride: { getHost: () => '127.0.0.1', getPort: () => 9222 },
      activePort: 9222,
      chromeHeadless: true,
      chromeProcess: null,
      chromeProfileName: 'superpowers-chrome',
      chromeUserDataDir: null,
      _profileExplicit: false,
    };
    const chromeHttp = async () => ({});
    const getTabs = async () => [];
    const newTab = async () => ({});
    return { ...(_attachChromeProcess({ state, chromeHttp, getTabs, newTab })), state };
  }

  // node:test doesn't give us `before`/`after` at the describe-block scope when
  // the suite uses standalone `it`s; do per-it setup/teardown via helper.
  function withTmpXdg(fn) {
    return async () => {
      const fs = require('node:fs');
      const path = require('node:path');
      const os = require('node:os');
      tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-chrome-process-lock-'));
      originalXdg = process.env.XDG_CACHE_HOME;
      process.env.XDG_CACHE_HOME = tmpRoot;
      // Force re-require so lib/profile-lock and chrome-launcher-helpers see the new env.
      const r = createRequire(import.meta.url);
      delete r.cache[r.resolve('../../skills/browsing/lib/profile-lock.js')];
      delete r.cache[r.resolve('../../skills/browsing/lib/chrome-launcher-helpers.js')];
      delete r.cache[r.resolve('../../skills/browsing/lib/chrome-process.js')];
      _attachChromeProcess = r('../../skills/browsing/lib/chrome-process.js').attachChromeProcess;

      try {
        await fn();
      } finally {
        if (originalXdg === undefined) delete process.env.XDG_CACHE_HOME;
        else process.env.XDG_CACHE_HOME = originalXdg;
        try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    };
  }

  it('first session keeps the default profile name', withTmpXdg(async () => {
    const fs = require('node:fs');
    // Direct check that acquireWithFallback picks the base name when no
    // lock exists. We don't drive startChrome end-to-end here — the launcher
    // would try to spawn real Chrome — but the integration we care about
    // (does the bridge select the right profile name?) lives in the lock
    // module, which is what this asserts.
    const lock = require('../../skills/browsing/lib/profile-lock.js');
    const r = lock.acquireWithFallback('superpowers-chrome');
    assert.equal(r.profileName, 'superpowers-chrome');
    assert.equal(r.slot, 1);
    // Confirm the lock file is actually on disk under the tmp XDG_CACHE_HOME.
    assert.ok(r.lockPath.startsWith(tmpRoot), `lock path should live under ${tmpRoot}, got ${r.lockPath}`);
    assert.equal(fs.existsSync(r.lockPath), true);
  }));

  it('second session falls through to -2 when base is held', withTmpXdg(async () => {
    const lock = require('../../skills/browsing/lib/profile-lock.js');
    // First session takes the base.
    const first = lock.acquireWithFallback('superpowers-chrome');
    assert.equal(first.profileName, 'superpowers-chrome');
    // Second session sees the live lock (we as the test process are alive)
    // and picks the next slot.
    const second = lock.acquireWithFallback('superpowers-chrome');
    assert.equal(second.profileName, 'superpowers-chrome-2');
    assert.equal(second.slot, 2);
    assert.notEqual(first.lockPath, second.lockPath);
  }));

  it('setProfileName flags the profile as explicit', withTmpXdg(async () => {
    const { setProfileName, state } = setupForLock();
    setProfileName('shared-chrome');
    assert.equal(state.chromeProfileName, 'shared-chrome');
    assert.equal(state._profileExplicit, true, 'setProfileName must mark profile explicit so the lock skips disambiguation');
  }));
});

describe('chrome-process: getBrowserMode for adopted Chrome', () => {
  function setupWithLiveChromeStub({ activePort = 9555, port = 9555 } = {}) {
    // Start a tiny HTTP server that satisfies isPortAlive's
    // GET /json/version probe (it expects a JSON body with a `Browser` field).
    return new Promise((resolve) => {
      const http = require('node:http');
      const server = http.createServer((req, res) => {
        if (req.url === '/json/version') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ Browser: 'Chrome/test', 'WebKit-Version': 'x' }));
        } else {
          res.writeHead(404); res.end();
        }
      });
      server.listen(port, '127.0.0.1', () => {
        const state = {
          hostOverride: {
            getHost: () => '127.0.0.1',
            getPort: () => 9222,
          },
          activePort,
          chromeHeadless: false,
          chromeProcess: null,
          chromeProfileName: 'superpowers-chrome',
          chromeUserDataDir: null,
        };
        const chromeHttp = async () => ({});
        const getTabs = async () => [];
        const newTab = async () => ({});
        const api = attachChromeProcess({ state, chromeHttp, getTabs, newTab });
        resolve({ ...api, state, close: () => new Promise(r => server.close(r)) });
      });
    });
  }

  it('running:true and a pid even though state.chromeProcess is null', async () => {
    const { getBrowserMode, close } = await setupWithLiveChromeStub({ activePort: 9555, port: 9555 });
    try {
      const mode = await getBrowserMode();
      assert.equal(mode.running, true, 'should report running:true when port responds');
      assert.equal(typeof mode.pid, 'number', 'pid should be a number (resolved via port scan)');
      assert.ok(mode.pid > 0, 'pid should be positive');
      assert.equal(mode.port, 9555);
    } finally {
      await close();
    }
  });

  it('running:false and pid:null when no Chrome is on activePort', async () => {
    const { getBrowserMode, state } = setup();
    // Probe a port nothing listens on. NOT the shared default 9222 — a real
    // Chrome from a parallel suite (e.g. the smoke) binds 9222 and made this
    // flaky. Port 1 is privileged/unbound (mirrors the sibling test below).
    state.activePort = 1;
    const mode = await getBrowserMode();
    assert.equal(mode.running, false, 'no listener → running:false');
    assert.equal(mode.pid, null, 'no listener → pid:null');
  });

  it('running:false hides any pid that might have been resolved', async () => {
    // Even if findPidOnPort returned a value, we should not advertise it
    // when isPortAlive came back false.
    const { getBrowserMode, state } = setup();
    state.activePort = 1; // privileged port, definitely no chrome
    const mode = await getBrowserMode();
    assert.equal(mode.running, false);
    assert.equal(mode.pid, null);
  });
});

// ---------------------------------------------------------------------------
// Issue #46: a spawn failure emits 'error' on the ChildProcess; without a
// listener that's an uncaught exception that kills the whole MCP server.
// The likeliest trigger is user input: CHROME_WS_BROWSER pointing at a
// directory (e.g. the .app bundle instead of the inner binary) passes the
// existsSync guard and fails at spawn.
// ---------------------------------------------------------------------------

describe('chrome-process: spawn failure surfaces as an error, not a crash', () => {
  const HELPERS_PATH = require.resolve('../../skills/browsing/lib/chrome-launcher-helpers.js');

  it('startChrome rejects when the spawned proc emits error', async () => {
    const origHelpers = require.cache[HELPERS_PATH];
    const origCp = require.cache['child_process'];

    const fakeHelpers = {
      readProfileMeta: () => null,
      writeProfileMeta: () => {},
      clearProfileMeta: () => {},
      isPortAlive: async () => false,
      findAvailablePort: async () => 9333,
      findPidOnPort: () => null,
      findOrphanChromeForProfile: () => null,
      buildChromeArgs: () => ['--fake'],
      getChromeProfileDir: () => '/tmp/fake-profile',
      getXdgCacheHome: () => process.env.XDG_CACHE_HOME,
      resolveProfileChrome: () => null,
      isProcessForProfile: () => false,
    };
    require.cache[HELPERS_PATH] = {
      id: HELPERS_PATH, filename: HELPERS_PATH, loaded: true, exports: fakeHelpers,
    };
    require.cache['child_process'] = {
      id: 'child_process', filename: 'child_process', loaded: true,
      exports: {
        spawn: () => {
          const proc = makeFakeProc();
          // EACCES/EISDIR arrive asynchronously, after spawn returns.
          setImmediate(() => proc.emit('error', new Error('spawn EACCES')));
          return proc;
        },
      },
    };
    delete require.cache[CHROME_PROCESS_PATH];
    const { attachChromeProcess: fresh } = require(CHROME_PROCESS_PATH);

    try {
      const state = {
        hostOverride: { getHost: () => '127.0.0.1', getPort: () => 9222 },
        activePort: 9222,
        chromeHeadless: true,
        chromeProcess: null,
        chromeProfileName: 'test-spawn-error',
        chromeUserDataDir: '/tmp/fake-profile',
      };
      const { startChrome } = fresh({
        state,
        chromeHttp: async () => ({}),
        getTabs: async () => [],
        newTab: async () => ({}),
      });

      await assert.rejects(
        () => startChrome(true, null, null),
        /Failed to launch Chrome/,
        'spawn error must reject startChrome, not crash the process'
      );
      assert.equal(state.chromeProcess, null, 'dead handle must be cleared');
    } finally {
      if (origHelpers) { require.cache[HELPERS_PATH] = origHelpers; }
      else { delete require.cache[HELPERS_PATH]; }
      if (origCp) { require.cache['child_process'] = origCp; }
      else { delete require.cache['child_process']; }
      delete require.cache[CHROME_PROCESS_PATH];
      require(CHROME_PROCESS_PATH);
    }
  });
});

// ---------------------------------------------------------------------------
// CHROME_WS_BROWSER: env override of binary auto-detection in the MCP launch
// path (issue #40). The CLI honored it already; chrome-process.js must too.
// ---------------------------------------------------------------------------

describe('chrome-process: CHROME_WS_BROWSER overrides binary auto-detection', () => {
  const HELPERS_PATH = require.resolve('../../skills/browsing/lib/chrome-launcher-helpers.js');

  // Runs startChrome with fake helpers and a spawn stub that records the
  // binary path and flips isPortAlive to true so the readiness poll returns
  // immediately.
  async function captureSpawnPath() {
    const spawned = [];
    let spawnCalled = false;

    const origHelpers = require.cache[HELPERS_PATH];
    const origCp = require.cache['child_process'];

    const fakeHelpers = {
      readProfileMeta: () => null,
      writeProfileMeta: () => {},
      clearProfileMeta: () => {},
      isPortAlive: async () => spawnCalled,
      findAvailablePort: async () => 9333,
      findPidOnPort: () => null,
      findOrphanChromeForProfile: () => null,
      buildChromeArgs: () => ['--fake'],
      getChromeProfileDir: () => '/tmp/fake-profile',
      getXdgCacheHome: () => process.env.XDG_CACHE_HOME,
      resolveProfileChrome: () => null,
      isProcessForProfile: () => false,
    };

    require.cache[HELPERS_PATH] = {
      id: HELPERS_PATH, filename: HELPERS_PATH, loaded: true, exports: fakeHelpers,
    };
    require.cache['child_process'] = {
      id: 'child_process', filename: 'child_process', loaded: true,
      exports: {
        spawn: (path) => {
          spawned.push(path);
          spawnCalled = true;
          return makeFakeProc();
        },
      },
    };
    delete require.cache[CHROME_PROCESS_PATH];
    const { attachChromeProcess: fresh } = require(CHROME_PROCESS_PATH);

    try {
      const state = {
        hostOverride: { getHost: () => '127.0.0.1', getPort: () => 9222 },
        activePort: 9222,
        chromeHeadless: true,
        chromeProcess: null,
        chromeProfileName: 'test-env-override',
        chromeUserDataDir: '/tmp/fake-profile',
      };
      const { startChrome } = fresh({
        state,
        chromeHttp: async () => ({}),
        getTabs: async () => [],
        newTab: async () => ({}),
      });
      await startChrome(true, null, null);
      return spawned;
    } finally {
      if (origHelpers) { require.cache[HELPERS_PATH] = origHelpers; }
      else { delete require.cache[HELPERS_PATH]; }
      if (origCp) { require.cache['child_process'] = origCp; }
      else { delete require.cache['child_process']; }
      delete require.cache[CHROME_PROCESS_PATH];
      require(CHROME_PROCESS_PATH);
    }
  }

  it('spawns the CHROME_WS_BROWSER binary when the path exists', async () => {
    const prior = process.env.CHROME_WS_BROWSER;
    // process.execPath is a guaranteed-existing binary on every platform.
    process.env.CHROME_WS_BROWSER = process.execPath;
    try {
      const spawned = await captureSpawnPath();
      assert.deepEqual(spawned, [process.execPath]);
    } finally {
      if (prior === undefined) delete process.env.CHROME_WS_BROWSER;
      else process.env.CHROME_WS_BROWSER = prior;
    }
  });

  it('falls back to auto-detection when the CHROME_WS_BROWSER path is missing', async () => {
    const { existsSync } = require('fs');
    const { platform } = require('os');
    const chromePaths = {
      darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
      linux: ['/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'],
      win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'],
    };
    if (!(chromePaths[platform()] || []).some(p => existsSync(p))) {
      return; // self-skip: fallback needs a real auto-detectable Chrome
    }

    const prior = process.env.CHROME_WS_BROWSER;
    const bogus = '/nonexistent/chrome-ws-browser-override';
    process.env.CHROME_WS_BROWSER = bogus;
    try {
      const spawned = await captureSpawnPath();
      assert.equal(spawned.length, 1);
      assert.notEqual(spawned[0], bogus, 'missing override must not be spawned');
      assert.ok(existsSync(spawned[0]), 'fallback must resolve to a real binary');
    } finally {
      if (prior === undefined) delete process.env.CHROME_WS_BROWSER;
      else process.env.CHROME_WS_BROWSER = prior;
    }
  });
});

describe('chrome-process: lifetime policy', () => {
  const HELPERS_PATH = require.resolve('../../skills/browsing/lib/chrome-launcher-helpers.js');
  const CHROME_PROCESS_PATH = require.resolve('../../skills/browsing/lib/chrome-process.js');

  function makeFakeProc(pid = 4242) {
    const proc = new EventEmitter();
    proc.pid = pid;
    proc.unref = () => {};
    return proc;
  }

  function makeState(overrides = {}) {
    return {
      hostOverride: { getHost: () => '127.0.0.1', getPort: () => 9222 },
      activePort: 9222,
      chromeHeadless: true,
      chromeProcess: null,
      chromeProfileName: 'superpowers-chrome',
      chromeUserDataDir: '/tmp/fake-profile',
      // Skip real lock acquisition; release() on this path is a no-op.
      _profileLockPath: '/tmp/fake-profile.mcp.lock',
      ...overrides,
    };
  }

  async function withFakeChrome(testFn, { helpers = {} } = {}) {
    // Load a fresh copy of the real helpers, not whatever a previous test may
    // have left in the cache, so sentinel identities and defaults stay real.
    const origHelpers = require.cache[HELPERS_PATH];
    delete require.cache[HELPERS_PATH];
    const realHelpers = require(HELPERS_PATH);
    const origCp = require.cache['child_process'];
    const realCp = require('child_process');
    const fakeHelpers = {
      ...realHelpers,
      findOrphanChromeForProfile: () => null,
      findAvailablePort: async () => 9333,
      readProfileMeta: () => null,
      writeProfileMeta: () => {},
      ...helpers,
    };
    require.cache[HELPERS_PATH] = {
      id: HELPERS_PATH, filename: HELPERS_PATH, loaded: true, exports: fakeHelpers,
    };

    const spawnCalls = [];
    const fakeSpawn = (bin, args, opts) => {
      const proc = makeFakeProc();
      spawnCalls.push({ bin, args, opts, proc });
      return proc;
    };
    require.cache['child_process'] = {
      id: 'child_process', filename: 'child_process', loaded: true,
      exports: { ...realCp, spawn: fakeSpawn },
    };

    delete require.cache[CHROME_PROCESS_PATH];
    const moduleExports = require(CHROME_PROCESS_PATH);
    const { attachChromeProcess: fresh } = moduleExports;
    try {
      return await testFn({ fresh, spawnCalls, moduleExports });
    } finally {
      if (origHelpers) require.cache[HELPERS_PATH] = origHelpers;
      else delete require.cache[HELPERS_PATH];
      if (origCp) require.cache['child_process'] = origCp;
      else delete require.cache['child_process'];
      delete require.cache[CHROME_PROCESS_PATH];
      require(CHROME_PROCESS_PATH);
    }
  }

  function setEnv(t, name, value) {
    const prev = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (prev === undefined) delete process.env[name];
      else process.env[name] = prev;
    });
  }

  function mockKill(t) {
    const calls = [];
    const dead = new Set();
    const origKill = process.kill;
    process.kill = (pid, signal) => {
      calls.push({ pid, signal });
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        dead.add(pid);
        return;
      }
      if (signal === 0 && dead.has(pid)) {
        const err = new Error('ESRCH');
        err.code = 'ESRCH';
        throw err;
      }
    };
    t.after(() => { process.kill = origKill; });
    return calls;
  }

  it('detaches Chrome for the default idle lifetime so it survives MCP exit', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, true);
      assert.equal(spawnCalls.length, 1);
      assert.equal(spawnCalls[0].opts.detached, true,
        'idle Chrome must be in its own process group to survive MCP teardown');
      assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    }, { helpers: { isPortAlive: async () => true } });
  });

  it('keeps Chrome in the MCP process group for session lifetime', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await startChrome(true, null, null);
      assert.equal(spawnCalls[0].opts.detached, false,
        'session Chrome should share the MCP process group');
    }, { helpers: { isPortAlive: async () => true } });
  });

  it('detaches Chrome for persistent lifetime', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'persistent');
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await startChrome(true, null, null);
      assert.equal(spawnCalls[0].opts.detached, true);
    }, { helpers: { isPortAlive: async () => true } });
  });

  it('reconnect records lastUsedAt and marks the session as using Chrome', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    const meta = {
      port: 9222,
      pid: 1234,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    };
    let written = null;
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, false, 'reconnect must not spawn');
      assert.ok(written && written.lastUsedAt, 'reconnect must record lastUsedAt');
      assert.equal(state.chromeEverActive, true);
    }, {
      helpers: {
        readProfileMeta: () => meta,
        writeProfileMeta: (_name, data) => { written = data; },
        isPortAlive: async () => true,
        resolveProfileChrome: () => ({ pid: 1234, port: 9222 }),
      },
    });
  });

  it('idle-expired Chrome on our own profile is killed and replaced', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    const kills = mockKill(t);
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    let cleared = false;
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, true, 'expired Chrome should be replaced by a fresh one');
      assert.ok(kills.some(k => k.pid === 4321 && k.signal === 'SIGTERM'),
        'expired Chrome should receive SIGTERM');
      assert.ok(cleared, 'expired meta should be cleared');
      assert.equal(spawnCalls.length, 1);
    }, {
      helpers: {
        readProfileMeta: () => ({ port: 9222, pid: 1234, startedAt: old }),
        writeProfileMeta: () => {},
        clearProfileMeta: () => { cleared = true; },
        isPortAlive: async () => true,
        resolveProfileChrome: (_name, opts) => (
          opts && opts.hintPid ? { pid: 4321, port: 9222 } : null
        ),
      },
    });
  });

  it('session mode replaces an orphaned Chrome on its own profile', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    const freshMeta = {
      port: 9222,
      pid: 1234,
      startedAt: new Date().toISOString(),
    };
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState({ chromeOwned: false });
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, true, 'session orphan should be replaced, not adopted');
      assert.ok(kills.some(k => k.pid === 4321 && k.signal === 'SIGTERM'));
      assert.equal(spawnCalls.length, 1);
    }, {
      helpers: {
        readProfileMeta: () => freshMeta,
        writeProfileMeta: () => {},
        clearProfileMeta: () => {},
        isPortAlive: async () => true,
        resolveProfileChrome: (_name, opts) => (
          opts && opts.hintPid ? { pid: 4321, port: 9222 } : null
        ),
      },
    });
  });

  it('session mode reconnects to a Chrome this session spawned', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    const freshMeta = {
      port: 9222,
      pid: 1234,
      startedAt: new Date().toISOString(),
    };
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState({ chromeOwned: true });
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, false);
      assert.equal(spawnCalls.length, 0);
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        readProfileMeta: () => freshMeta,
        writeProfileMeta: () => {},
        isPortAlive: async () => true,
        resolveProfileChrome: () => ({ pid: 1234, port: 9222 }),
      },
    });
  });

  it('fresh Chrome on our own profile is reconnected, not killed', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    const kills = mockKill(t);
    const freshMeta = {
      port: 9222,
      pid: 1234,
      startedAt: new Date().toISOString(),
    };
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, false);
      assert.equal(spawnCalls.length, 0);
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        readProfileMeta: () => freshMeta,
        writeProfileMeta: () => {},
        isPortAlive: async () => true,
        resolveProfileChrome: () => ({ pid: 1234, port: 9222 }),
      },
    });
  });

  it('reapIdleChromes kills expired unlocked profiles and skips locked or fresh ones', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const fresh = new Date().toISOString();
    fs.writeFileSync(path.join(profilesDir, 'superpowers-chrome-2.meta.json'),
      JSON.stringify({ port: 9225, pid: 2002, startedAt: old }));
    fs.writeFileSync(path.join(profilesDir, 'superpowers-chrome-3.meta.json'),
      JSON.stringify({ port: 9226, pid: 2003, startedAt: fresh }));
    fs.writeFileSync(path.join(profilesDir, 'superpowers-chrome-4.meta.json'),
      JSON.stringify({ port: 9227, pid: 2004, startedAt: old }));

    const profileLock = require('../../skills/browsing/lib/profile-lock.js');
    const lockPath = profileLock.acquire('superpowers-chrome-4');
    t.after(() => profileLock.release(lockPath));

    const kills = mockKill(t);

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();

      assert.deepEqual(kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid), [3002]);
      assert.equal(fs.existsSync(path.join(profilesDir, 'superpowers-chrome-2.meta.json')), false,
        'reaped profile meta should be removed');
      assert.equal(fs.existsSync(path.join(profilesDir, 'superpowers-chrome-3.meta.json')), true,
        'fresh profile must survive');
      assert.equal(fs.existsSync(path.join(profilesDir, 'superpowers-chrome-4.meta.json')), true,
        'locked profile must survive');
    }, {
      helpers: {
        resolveProfileChrome: (name) => ({
          'superpowers-chrome-2': { pid: 3002, port: 9225 },
          'superpowers-chrome-3': { pid: 3003, port: 9226 },
          'superpowers-chrome-4': { pid: 3004, port: 9227 },
        }[name] || null),
      },
    });
  });

  it('never kills a process that is not the managed Chrome for the profile', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'victim.meta.json');
    fs.writeFileSync(metaPath,
      JSON.stringify({ port: 45678, pid: process.pid, startedAt: old }));

    const kills = mockKill(t);

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0,
        'a stale meta port owned by a non-managed process must not be killed');
      assert.equal(fs.existsSync(metaPath), true);
    }, {
      helpers: {
        // The port is owned by something that is not our managed Chrome.
        resolveProfileChrome: () => null,
      },
    });
  });

  it('skips a profile that is locked and refreshed while another profile is being reaped', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    fs.writeFileSync(path.join(profilesDir, 'reap-a.meta.json'),
      JSON.stringify({ port: 9225, pid: 2002, startedAt: old }));
    fs.writeFileSync(path.join(profilesDir, 'reap-b.meta.json'),
      JSON.stringify({ port: 9226, pid: 2003, startedAt: old }));

    const profileLock = require('../../skills/browsing/lib/profile-lock.js');
    let lockB = null;
    t.after(() => { if (lockB) profileLock.release(lockB); });

    const dead = new Set();
    const kills = [];
    const origKill = process.kill;
    process.kill = (pid, signal) => {
      kills.push({ pid, signal });
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        dead.add(pid);
        if (pid === 3002 && !lockB) {
          // Simulate another MCP claiming reap-b and refreshing it while
          // the reaper is busy with reap-a.
          lockB = profileLock.acquire('reap-b');
          fs.writeFileSync(path.join(profilesDir, 'reap-b.meta.json'),
            JSON.stringify({ port: 9226, pid: 3003, startedAt: new Date().toISOString() }));
        }
        return;
      }
      if (signal === 0 && dead.has(pid)) {
        const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
      }
    };
    t.after(() => { process.kill = origKill; });

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.deepEqual(kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid), [3002]);
      assert.equal(fs.existsSync(path.join(profilesDir, 'reap-b.meta.json')), true,
        'a profile locked and refreshed mid-sweep must survive');
    }, {
      helpers: {
        resolveProfileChrome: (name) => ({
          'reap-a': { pid: 3002, port: 9225 },
          'reap-b': { pid: 3003, port: 9226 },
        }[name] || null),
      },
    });
  });

  it('session mode reaps unlocked profiles regardless of idle age', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const fresh = new Date().toISOString();
    const metaPath = path.join(profilesDir, 'reap-s.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9230, pid: 2007, startedAt: fresh }));

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.deepEqual(kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid), [3007]);
      assert.equal(fs.existsSync(metaPath), false,
        'session-mode orphan should be reaped even when fresh');
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 3007, port: 9230 }),
      },
    });
  });

  it('fails closed when a profile lock is corrupt', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'reap-c.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9228, pid: 2005, startedAt: old }));

    const profileLock = require('../../skills/browsing/lib/profile-lock.js');
    fs.writeFileSync(profileLock.getProfileLockPath('reap-c'), '{not json');

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0,
        'an unreadable lock must be treated as held');
      assert.equal(fs.existsSync(metaPath), true);
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 3005, port: 9228 }),
      },
    });
  });

  it('reaps a profile whose lock holder is dead', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'reap-d.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9229, pid: 2006, startedAt: old }));

    const profileLock = require('../../skills/browsing/lib/profile-lock.js');
    fs.writeFileSync(
      profileLock.getProfileLockPath('reap-d'),
      JSON.stringify({ pid: 999999, mcpPid: 999999, startedAt: old, version: 1 })
    );

    const origKill = process.kill;
    const kills = [];
    process.kill = (pid, signal) => {
      if (signal === 0) {
        const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
      }
      kills.push({ pid, signal });
    };
    t.after(() => { process.kill = origKill; });

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.deepEqual(kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid), [3006]);
      assert.equal(fs.existsSync(metaPath), false);
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 3006, port: 9229 }),
      },
    });
  });

  it('does not delete a meta file that another session refreshed during the kill', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'reap-a.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9225, pid: 2002, startedAt: old }));

    const dead = new Set();
    const origKill = process.kill;
    process.kill = (pid, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        dead.add(pid);
        if (pid === 3002) {
          fs.writeFileSync(metaPath,
            JSON.stringify({ port: 9225, pid: 3002, startedAt: old, lastUsedAt: new Date().toISOString() }));
        }
        return;
      }
      if (signal === 0 && dead.has(pid)) {
        const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
      }
    };
    t.after(() => { process.kill = origKill; });

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(fs.existsSync(metaPath), true,
        'fresh meta written during the kill must not be deleted');
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 3002, port: 9225 }),
      },
    });
  });

  it('killChrome does not kill an unmanaged process on the active port', async (t) => {
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: null, activePort: 9222 });
      const { killChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await killChrome();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        resolveProfileChrome: () => null,
      },
    });
  });

  it('terminatePid escalates to SIGKILL when SIGTERM is ignored', async () => {
    const { spawn } = require('child_process');
    await withFakeChrome(async ({ moduleExports }) => {
      const child = spawn(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
        { stdio: 'ignore' }
      );
      try {
        const ok = await moduleExports.terminatePid(child.pid, { termWaitMs: 300, killWaitMs: 1000 });
        assert.equal(ok, true);
        assert.throws(() => process.kill(child.pid, 0), /ESRCH/);
      } finally {
        try { process.kill(child.pid, 'SIGKILL'); } catch {}
      }
    });
  });

  it('createSession exposes shutdownAllSessions', () => {
    const { createSession } = require('../../skills/browsing/chrome-ws-lib.js');
    const session = createSession();
    assert.equal(typeof session.shutdownAllSessions, 'function');
  });

  it('shutdownAllSessions awaits every session before resolving', async (t) => {
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh, moduleExports }) => {
      const makeSession = (pid) => fresh({
        state: makeState({ chromeProcess: { pid }, chromeOwned: true, chromeEverActive: false }),
        chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      makeSession(1111);
      makeSession(2222);
      await moduleExports.shutdownAllSessions();
      const signaled = kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid).sort();
      assert.deepEqual(signaled, [1111, 2222]);
    });
  });

  it('shutdownChrome kills Chrome in session mode when the session used it', async (t) => {
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: { pid: 1234 }, chromeEverActive: true, chromeOwned: true });
      const { shutdownChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await shutdownChrome();
      assert.ok(kills.some(k => k.pid === 1234 && k.signal === 'SIGTERM'));
    });
  });

  it('shutdownChrome kills a spawned Chrome even if readiness never completed', async (t) => {
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: { pid: 1234 }, chromeEverActive: false, chromeOwned: true });
      const { shutdownChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await shutdownChrome();
      assert.ok(kills.some(k => k.pid === 1234 && k.signal === 'SIGTERM'));
    });
  });

  it('shutdownChrome does not kill a reconnected or shared Chrome in session mode', async (t) => {
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: null, chromeEverActive: true, chromeOwned: false });
      const { shutdownChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await shutdownChrome();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 4321, port: 9222 }),
      },
    });
  });

  it('killChrome does not signal a chromeProcess handle marked as not owned', async (t) => {
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: { pid: 1234 }, chromeOwned: false });
      const { killChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await killChrome();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
      assert.equal(state.chromeProcess, null);
    });
  });

  it('shutdownChrome leaves Chrome alone in idle mode', async (t) => {
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: { pid: 1234 }, chromeEverActive: true, chromeOwned: true });
      const { shutdownChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await shutdownChrome();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    });
  });

  it('shutdownChrome never kills a Chrome the session never used', async (t) => {
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: null, chromeEverActive: false, chromeOwned: false });
      const { shutdownChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await shutdownChrome();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    });
  });

  it('leaves meta in place when an idle Chrome refuses to die', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'reap-stubborn.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9231, pid: 2008, startedAt: old }));

    const signals = [];
    const origKill = process.kill;
    process.kill = (pid, signal) => { signals.push({ pid, signal }); };
    t.after(() => { process.kill = origKill; });

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.ok(signals.some(k => k.pid === 3008 && k.signal === 'SIGKILL'),
        'a Chrome that ignores SIGTERM must be escalated to SIGKILL');
      assert.equal(fs.existsSync(metaPath), true,
        'meta must survive so the next sweep can retry');
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 3008, port: 9231 }),
      },
    });
  });

  it('adopts an orphan found by full scan and marks ownership', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState({ chromeOwned: false });
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, false);
      assert.equal(state.chromeOwned, true);
      assert.equal(spawnCalls.length, 0);
    }, {
      helpers: {
        readProfileMeta: () => null,
        writeProfileMeta: () => {},
        isPortAlive: async () => true,
        resolveProfileChrome: (_name, opts) => (
          opts && opts.hintPid ? null : { pid: 4321, port: 9222 }
        ),
      },
    });
  });

  it('session mode replaces an orphan found by full scan', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState({ chromeOwned: false });
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, true);
      assert.ok(kills.some(k => k.pid === 4321 && k.signal === 'SIGTERM'));
      assert.equal(spawnCalls.length, 1);
    }, {
      helpers: {
        readProfileMeta: () => null,
        writeProfileMeta: () => {},
        clearProfileMeta: () => {},
        isPortAlive: async () => true,
        resolveProfileChrome: (_name, opts) => (
          opts && opts.hintPid ? null : { pid: 4321, port: 9222 }
        ),
      },
    });
  });

  it('explicit profile sharing reconnects instead of killing the shared Chrome', async (t) => {
    const { spawn } = require('child_process');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-share-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profileLock = require('../../skills/browsing/lib/profile-lock.js');
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
    const lockPath = profileLock.getProfileLockPath('shared-test');
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: holder.pid, mcpPid: holder.pid, startedAt: new Date().toISOString(), version: 1 }));

    const origKill = process.kill;
    const kills = [];
    process.kill = (pid, signal) => {
      if (signal === 0) return origKill(pid, signal);
      kills.push({ pid, signal });
    };
    t.after(() => { process.kill = origKill; });

    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({
        chromeProfileName: 'shared-test',
        chromeOwned: false,
        _profileExplicit: true,
        _profileLockPath: null,
      });
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      const spawned = await startChrome(true, null, null);
      assert.equal(spawned, false, 'shared Chrome should be reconnected');
      assert.equal(state._profileLockPath, null, 'live holder keeps the lock');
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        readProfileMeta: () => ({ port: 9222, pid: 1234, startedAt: new Date().toISOString() }),
        writeProfileMeta: () => {},
        isPortAlive: async () => true,
        resolveProfileChrome: () => ({ pid: 1234, port: 9222 }),
      },
    });
  });

  it('clears stale meta when the recorded Chrome is gone and the port is free', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'stale-gone.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9232, pid: 999999, startedAt: old }));

    const origKill = process.kill;
    process.kill = (_pid, signal) => {
      if (signal === 0) {
        const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
      }
    };
    t.after(() => { process.kill = origKill; });

    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(fs.existsSync(metaPath), false);
    }, {
      helpers: {
        resolveProfileChrome: () => null,
        findPidOnPort: () => null,
      },
    });
  });

  it('session mode does not reap persistent or unexpired idle profiles', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const fresh = new Date().toISOString();
    const files = {
      persist: { port: 9301, pid: 4001, startedAt: old, lifetime: 'persistent' },
      idlefresh: { port: 9302, pid: 4002, startedAt: fresh, lifetime: 'idle', idleMs: 3_600_000 },
      session: { port: 9303, pid: 4003, startedAt: fresh, lifetime: 'session' },
      legacy: { port: 9304, pid: 4004, startedAt: old },
    };
    for (const [name, meta] of Object.entries(files)) {
      fs.writeFileSync(path.join(profilesDir, `${name}.meta.json`), JSON.stringify(meta));
    }

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.deepEqual(
        kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid).sort(),
        [4003, 4004]
      );
      assert.equal(fs.existsSync(path.join(profilesDir, 'persist.meta.json')), true);
      assert.equal(fs.existsSync(path.join(profilesDir, 'idlefresh.meta.json')), true);
      assert.equal(fs.existsSync(path.join(profilesDir, 'session.meta.json')), false);
      assert.equal(fs.existsSync(path.join(profilesDir, 'legacy.meta.json')), false);
    }, {
      helpers: {
        resolveProfileChrome: (name) => ({
          persist: { pid: 4001, port: 9301 },
          idlefresh: { pid: 4002, port: 9302 },
          session: { pid: 4003, port: 9303 },
          legacy: { pid: 4004, port: 9304 },
        }[name] || null),
      },
    });
  });

  it('idle mode leaves a persistent profile alone even when it is old', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'persist.meta.json');
    fs.writeFileSync(metaPath,
      JSON.stringify({ port: 9301, pid: 4001, startedAt: old, lifetime: 'persistent' }));

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
      assert.equal(fs.existsSync(metaPath), true);
    }, {
      helpers: {
        resolveProfileChrome: () => ({ pid: 4001, port: 9301 }),
      },
    });
  });

  it('session mode reaps a meta-less managed Chrome with no live lock', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'session');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(path.join(profilesDir, 'meta-less'), { recursive: true });

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.deepEqual(kills.filter(k => k.signal === 'SIGTERM').map(k => k.pid), [3010]);
    }, {
      helpers: {
        listManagedChromes: () => [{ profileName: 'meta-less', pid: 3010, port: 9234 }],
      },
    });
  });

  it('idle mode does not reap meta-less Chromes', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    fs.mkdirSync(path.join(temp, 'superpowers', 'browser-profiles', 'meta-less'), { recursive: true });

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        listManagedChromes: () => [{ profileName: 'meta-less', pid: 3010, port: 9234 }],
      },
    });
  });

  it('skips a profile claimed while identity is being resolved', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'reap-race.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9233, pid: 2009, startedAt: old }));

    const profileLock = require('../../skills/browsing/lib/profile-lock.js');
    let lockPath = null;
    t.after(() => { if (lockPath) profileLock.release(lockPath); });

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0,
        'a profile claimed during identity resolution must not be killed');
      assert.equal(fs.existsSync(metaPath), true);
    }, {
      helpers: {
        resolveProfileChrome: (name) => {
          if (!lockPath) lockPath = profileLock.acquire(name);
          return { pid: 3009, port: 9233 };
        },
      },
    });
  });

  it('terminatePid returns false when the process cannot be signaled', async () => {
    await withFakeChrome(async ({ moduleExports }) => {
      const origKill = process.kill;
      process.kill = (pid, signal) => {
        if (signal === 'SIGTERM') {
          const err = new Error('EPERM'); err.code = 'EPERM'; throw err;
        }
        return origKill(pid, signal);
      };
      try {
        const ok = await moduleExports.terminatePid(1234, { termWaitMs: 10, killWaitMs: 10 });
        assert.equal(ok, false);
      } finally {
        process.kill = origKill;
      }
    });
  });

  it('startChrome refuses to spawn when process inspection fails', async (t) => {
    setEnv(t, 'CHROME_WS_BROWSER', process.execPath);
    let cleared = false;
    await withFakeChrome(async ({ fresh, spawnCalls }) => {
      const state = makeState();
      const { startChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await assert.rejects(
        () => startChrome(true, null, null),
        /could not inspect processes/i
      );
      assert.equal(spawnCalls.length, 0);
      assert.equal(cleared, false);
    }, {
      helpers: {
        readProfileMeta: () => ({ port: 9222, pid: 1234, startedAt: new Date().toISOString() }),
        clearProfileMeta: () => { cleared = true; },
        resolveProfileChrome: () => PROCESS_INSPECTION_FAILED,
      },
    });
  });

  it('reaper skips profiles when process inspection fails', async (t) => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-reap-test-'));
    setEnv(t, 'XDG_CACHE_HOME', temp);
    setEnv(t, 'CHROME_WS_LIFETIME', 'idle:1h');
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

    const profilesDir = path.join(temp, 'superpowers', 'browser-profiles');
    fs.mkdirSync(profilesDir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const metaPath = path.join(profilesDir, 'unknown.meta.json');
    fs.writeFileSync(metaPath, JSON.stringify({ port: 9235, pid: 2010, startedAt: old }));

    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh: attach }) => {
      const state = makeState();
      const api = attach({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await api.reapIdleChromes();
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
      assert.equal(fs.existsSync(metaPath), true);
    }, {
      helpers: {
        resolveProfileChrome: () => PROCESS_INSPECTION_FAILED,
      },
    });
  });

  it('killChrome refuses to kill when process inspection fails', async (t) => {
    const kills = mockKill(t);
    await withFakeChrome(async ({ fresh }) => {
      const state = makeState({ chromeProcess: null, activePort: 9222 });
      const { killChrome } = fresh({
        state, chromeHttp: async () => ({}), getTabs: async () => [], newTab: async () => ({}),
      });
      await assert.rejects(() => killChrome(), /could not inspect processes/i);
      assert.equal(kills.filter(k => k.signal === 'SIGTERM').length, 0);
    }, {
      helpers: {
        resolveProfileChrome: () => PROCESS_INSPECTION_FAILED,
      },
    });
  });
});

describe('chrome-process: shutdown is bounded', () => {
  it('shutdownChrome resolves even when Chrome never answers', async (t) => {
    const prev = process.env.CHROME_WS_LIFETIME;
    process.env.CHROME_WS_LIFETIME = 'session';
    t.after(() => {
      if (prev === undefined) delete process.env.CHROME_WS_LIFETIME;
      else process.env.CHROME_WS_LIFETIME = prev;
    });

    const state = {
      hostOverride: { getHost: () => '127.0.0.1', getPort: () => 9222 },
      activePort: 9222,
      chromeHeadless: true,
      chromeProcess: { pid: 1234 },
      chromeEverActive: true,
      chromeOwned: true,
      chromeProfileName: 'superpowers-chrome',
      chromeUserDataDir: '/tmp/fake-profile',
      _profileLockPath: '/tmp/fake-profile.mcp.lock',
    };
    const kills = [];
    const dead = new Set();
    const origKill = process.kill;
    process.kill = (pid, signal) => {
      kills.push({ pid, signal });
      if (signal === 'SIGTERM' || signal === 'SIGKILL') { dead.add(pid); return; }
      if (signal === 0 && dead.has(pid)) {
        const err = new Error('ESRCH'); err.code = 'ESRCH'; throw err;
      }
    };
    t.after(() => { process.kill = origKill; });

    const { shutdownChrome } = attachChromeProcess({
      state,
      chromeHttp: () => new Promise(() => {}), // wedged: never resolves
      getTabs: async () => [],
      newTab: async () => ({}),
    });

    const started = Date.now();
    await shutdownChrome();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4000, `shutdown took ${elapsed}ms; must be bounded`);
    assert.ok(kills.some(k => k.pid === 1234 && k.signal === 'SIGTERM'),
      'bounded shutdown must still signal Chrome');
  });
});
