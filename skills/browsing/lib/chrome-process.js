const {
  readProfileMeta,
  writeProfileMeta,
  clearProfileMeta,
  isPortAlive,
  findAvailablePort,
  findPidOnPort,
  buildChromeArgs,
  getChromeProfileDir,
  getProfileMetaPath,
  getXdgCacheHome,
  isProcessForProfile,
  resolveProfileChrome,
  listManagedChromes,
  PROCESS_INSPECTION_FAILED,
} = require('./chrome-launcher-helpers');
const {
  parseLifetime,
  isIdleExpired,
  metaTouchIntervalMs,
} = require('./chrome-lifetime');
const profileLock = require('./profile-lock');
const { spawn } = require('child_process');
const { existsSync, mkdirSync, readdirSync, readFileSync, statSync, lstatSync } = require('fs');
const os = require('os');
const path = require('path');

const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]+$/;

// One process-level signal path for every session created in this process.
// Per-session handlers used to race: the first to finish called process.exit
// before the others had killed their Chrome.
const activeShutdowns = new Set();
let signalHandlersInstalled = false;

async function shutdownAllSessions() {
  await Promise.all(
    Array.from(activeShutdowns, (shutdown) => shutdown().catch(() => {}))
  );
}

function installSignalHandlers() {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  const handle = (code) => {
    shutdownAllSessions().finally(() => process.exit(code));
  };
  process.on('SIGINT', () => handle(130));
  process.on('SIGTERM', () => handle(143));
}

// SIGTERM, wait, SIGKILL, wait. Returns true once the process is gone.
async function terminatePid(pid, { termWaitMs = 1000, killWaitMs = 1000 } = {}) {
  const pidNum = Number(pid);
  if (!Number.isInteger(pidNum) || pidNum <= 0) return true;

  try { process.kill(pidNum, 'SIGTERM'); } catch (e) { return !!(e && e.code === 'ESRCH'); }

  let deadline = Date.now() + termWaitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!profileLock.isPidAlive(pidNum)) return true;
  }

  try { process.kill(pidNum, 'SIGKILL'); } catch (e) { return !!(e && e.code === 'ESRCH'); }

  deadline = Date.now() + killWaitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!profileLock.isPidAlive(pidNum)) return true;
  }

  return false;
}

/**
 * Chrome process lifecycle + profile management. Reads and writes session
 * state heavily, so it gets the state bag directly (not just helpers like
 * the action modules do). Also takes the few cross-section helpers it
 * needs — chromeHttp for graceful shutdown, getTabs/newTab for the
 * show/hide tab-restoration flow.
 *
 * `attachChromeProcess({ state, chromeHttp, getTabs, newTab })` returns
 * the bound methods.
 */
function attachChromeProcess({ state, chromeHttp, getTabs, newTab }) {
  // Read-once derived constants from the per-session host-override.
  const CHROME_DEBUG_HOST = state.hostOverride.getHost();
  const CHROME_DEBUG_PORT = state.hostOverride.getPort();

  // Lifetime policy for Chrome after this MCP exits. Parsed once per session;
  // tests may inject state.chromeLifetime directly.
  const lifetime = state.chromeLifetime || parseLifetime(process.env.CHROME_WS_LIFETIME);
  state.chromeLifetime = lifetime;

  installSignalHandlers();

  // Per-MCP-instance lock on the profile name. Acquired lazily on the first
  // startChrome that uses the default-derived profile. Released by the exit
  // handler below.
  function ensureProfileLock() {
    if (state._profileLockPath) return; // already locked

    // Don't auto-disambiguate when the caller (or env) was explicit about the
    // profile. An explicit profile signals intentional sharing — the user
    // wants subsequent MCPs to reconnect to that exact Chrome.
    if (state._profileExplicit) {
      const lockPath = profileLock.acquire(state.chromeProfileName);
      if (lockPath) state._profileLockPath = lockPath;
      // If we can't get it (another live MCP holds the same explicit name),
      // we still proceed — the existing reconnect/adopt flow takes over and
      // the user gets what they asked for: a shared Chrome.
      return;
    }

    const { profileName, lockPath, slot } =
      profileLock.acquireWithFallback(state.chromeProfileName);
    if (slot > 1) {
      console.error(
        `Another MCP holds profile '${state.chromeProfileName}'; ` +
        `using '${profileName}' instead. Set CHROME_WS_PROFILE to opt out of auto-disambiguation.`
      );
      state.chromeProfileName = profileName;
      // Force the launcher to rederive userDataDir from the new name on next
      // spawn — the cached one points at the old (locked) profile dir.
      state.chromeUserDataDir = null;
    }
    state._profileLockPath = lockPath;
  }

  // Release the lock when this MCP process exits. Registered once per attach.
  // Both 'exit' (clean) and the SIG* paths are covered. fs.unlinkSync in the
  // 'exit' handler is intentional — async work can't run there.
  if (!state._profileLockExitHandlerRegistered) {
    state._profileLockExitHandlerRegistered = true;
    const releaseOnce = () => {
      if (state._profileLockPath) {
        profileLock.release(state._profileLockPath);
        state._profileLockPath = null;
      }
    };
    process.on('exit', releaseOnce);
  }

  function getProfilesDir() {
    return path.join(getXdgCacheHome(), 'superpowers', 'browser-profiles');
  }

  function getMetaMtimeMs(profileName) {
    try {
      return statSync(getProfileMetaPath(profileName)).mtimeMs;
    } catch (_e) {
      return null;
    }
  }

  // startChrome() runs before every browser action. Refresh lastUsedAt at
  // most once a minute so idle reaping can distinguish a browser that is
  // still in use from one abandoned by a dead session.
  function touchProfileMeta(meta) {
    const now = Date.now();
    const interval = metaTouchIntervalMs(lifetime);
    if (state._lastMetaTouch && now - state._lastMetaTouch < interval) return;
    state._lastMetaTouch = now;
    try {
      writeProfileMeta(state.chromeProfileName, {
        ...meta,
        lastUsedAt: new Date(now).toISOString(),
      });
    } catch (_e) {
      // Best effort — a read-only cache dir must not break browser actions.
    }
  }

  // The policy that governs a profile's Chrome is the one recorded when it
  // was launched, not the policy of whichever MCP happens to be sweeping.
  // Legacy metas without a lifetime fall back to the current session's.
  function metaLifetime(meta) {
    const recorded = meta && meta.lifetime;
    const mode = ['session', 'idle', 'persistent'].includes(recorded)
      ? recorded
      : lifetime.mode;
    const idleMs = meta && Number.isFinite(meta.idleMs) ? meta.idleMs : lifetime.idleMs;
    return { mode, idleMs };
  }

  function readProfileMetaEntry(profileName) {
    const metaPath = getProfileMetaPath(profileName);
    let meta;
    try {
      if (!lstatSync(metaPath).isFile()) return null;
      meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    } catch (_e) {
      return null;
    }
    let mtimeMs = null;
    try { mtimeMs = statSync(metaPath).mtimeMs; } catch (_e) { /* keep null */ }
    return { profileName, meta, mtimeMs };
  }

  // Clear meta only if it still matches the snapshot we acted on. A different
  // MCP may have refreshed or replaced it while we were killing Chrome.
  function clearMetaIfUnchanged(entry) {
    if (!entry) return false;
    const current = readProfileMetaEntry(entry.profileName);
    if (current) {
      const same = current.mtimeMs === entry.mtimeMs &&
        JSON.stringify(current.meta) === JSON.stringify(entry.meta);
      if (!same) return false;
    }
    clearProfileMeta(entry.profileName);
    return true;
  }

  // Fail closed: an existing but unreadable/corrupt lock is treated as held.
  function isProfileLocked(profileName) {
    const lockPath = profileLock.getProfileLockPath(profileName);
    let stat;
    try { stat = lstatSync(lockPath); }
    catch (e) { return !(e && e.code === 'ENOENT'); }
    if (!stat.isFile()) return true; // FIFO/symlink: fail closed
    let raw;
    try { raw = readFileSync(lockPath, 'utf8'); } catch (_e) { return true; }
    let lock;
    try { lock = JSON.parse(raw); } catch (_e) { return true; }
    const lockPid = Number(lock && lock.pid);
    if (!Number.isInteger(lockPid) || lockPid <= 0) return true;
    return profileLock.isPidAlive(lockPid);
  }

  // Clear a stale meta only when its recorded process is gone AND nothing is
  // listening on its port. If lsof is unavailable the port check is null, so
  // this reduces to "recorded pid is dead".
  function clearStaleMetaIfChromeGone(entry) {
    const pid = Number(entry.meta && entry.meta.pid);
    const pidAlive = Number.isInteger(pid) && pid > 0 && profileLock.isPidAlive(pid);
    const port = Number(entry.meta && entry.meta.port);
    const listener = Number.isInteger(port) && port > 0 ? findPidOnPort(port) : null;
    if (!pidAlive && listener === null) {
      clearMetaIfUnchanged(entry);
    }
  }

  let lastReapAt = 0;
  async function reapIdleChromes() {
    const sessionMode = lifetime.mode === 'session';
    if (!sessionMode && lifetime.mode !== 'idle') return;
    const now = Date.now();
    if (now - lastReapAt < 5 * 60_000) return;
    lastReapAt = now;

    const dir = getProfilesDir();
    let files;
    try { files = readdirSync(dir); } catch (_e) { return; }

    for (const file of files) {
      if (!file.endsWith('.meta.json')) continue;
      const profileName = file.slice(0, -'.meta.json'.length);
      if (!PROFILE_NAME_RE.test(profileName)) continue;
      if (profileName === state.chromeProfileName) continue;

      const entry = readProfileMetaEntry(profileName);
      if (!entry) continue;
      const entryPolicy = metaLifetime(entry.meta);
      if (entryPolicy.mode === 'persistent') continue;
      if (entryPolicy.mode === 'idle' &&
          !isIdleExpired(entry.meta, Date.now(), entryPolicy.idleMs, entry.mtimeMs)) continue;
      if (isProfileLocked(profileName)) continue;

      // Re-read immediately before acting: another MCP may have locked or
      // refreshed this profile since the scan.
      const current = readProfileMetaEntry(profileName);
      if (!current) continue;
      const currentPolicy = metaLifetime(current.meta);
      if (currentPolicy.mode === 'persistent') continue;
      if (currentPolicy.mode === 'idle' &&
          !isIdleExpired(current.meta, Date.now(), currentPolicy.idleMs, current.mtimeMs)) continue;
      if (isProfileLocked(profileName)) continue;

      // Identity gate: only a verified managed Chrome for this exact profile
      // may be signaled. Stale meta ports are often reused by unrelated
      // processes, and a human's own browser must never be touched.
      const identity = resolveProfileChrome(profileName, {
        hintPid: current.meta && current.meta.pid,
        hintPort: current.meta && current.meta.port,
      });
      if (identity === PROCESS_INSPECTION_FAILED) continue;
      if (!identity) {
        clearStaleMetaIfChromeGone(current);
        continue;
      }

      // Identity resolution shells out to ps/lsof. Re-check the lock once more
      // so a profile claimed during that window is not killed.
      if (isProfileLocked(profileName)) continue;

      const killed = await terminatePid(identity.pid, { termWaitMs: 1000, killWaitMs: 500 });
      if (!killed) {
        console.error(`Idle Chrome did not exit after SIGKILL (profile: ${profileName}, pid: ${identity.pid})`);
        continue;
      }
      if (clearMetaIfUnchanged(current)) {
        const kind = currentPolicy.mode === 'session' ? 'orphaned' : 'idle';
        console.error(`Reaped ${kind} Chrome (profile: ${profileName}, pid: ${identity.pid}, port: ${identity.port})`);
      }
    }

    // Session-mode orphans that died before writing meta.json are invisible
    // to the meta scan. Look for managed Chromes with no meta and no live
    // lock. Idle/persistent callers do not reap these: their age is unknown.
    if (sessionMode) {
      for (const chrome of listManagedChromes()) {
        if (chrome.profileName === state.chromeProfileName) continue;
        if (existsSync(getProfileMetaPath(chrome.profileName))) continue;
        if (isProfileLocked(chrome.profileName)) continue;
        if (isProfileLocked(chrome.profileName)) continue;
        const killed = await terminatePid(chrome.pid, { termWaitMs: 1000, killWaitMs: 500 });
        if (killed) {
          console.error(`Reaped orphaned Chrome (profile: ${chrome.profileName}, pid: ${chrome.pid}, port: ${chrome.port})`);
        }
      }
    }
  }

  let shutdownPromise = null;
  function shutdownChrome() {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        if (lifetime.mode !== 'session') return;
        // Only kill Chrome this MCP actually started. A reconnected or
        // explicitly shared Chrome may belong to a human or another MCP.
        if (!state.chromeOwned) return;
        if (!state.chromeProcess && !state.chromeEverActive) return;
        // A wedged Chrome must not hold the MCP's exit open forever.
        await Promise.race([
          killChrome().catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
      })();
    }
    return shutdownPromise;
  }

  activeShutdowns.add(shutdownChrome);

  async function startChrome(headless = null, profileName = null, port = null) {
    if (headless !== null) {
      state.chromeHeadless = headless;
    }
    if (profileName !== null) {
      state.chromeProfileName = profileName;
      state._profileExplicit = true;
    }

    // First-call lock acquisition. Auto-disambiguates when the default profile
    // is contended; respects explicit profile choice.
    ensureProfileLock();

    // Reap browsers abandoned by earlier sessions before doing anything else.
    await reapIdleChromes();

    // --- Step 1: Reuse an already-running Chrome on this profile ---
    // Enables reconnection after MCP restart while Chrome is still alive.
    if (!port) {
      const meta = readProfileMeta(state.chromeProfileName);
      if (meta && meta.port) {
        const metaEntry = {
          profileName: state.chromeProfileName,
          meta,
          mtimeMs: getMetaMtimeMs(state.chromeProfileName),
        };
        const identity = resolveProfileChrome(state.chromeProfileName, {
          hintPid: meta.pid,
          hintPort: meta.port,
        });

        if (identity === PROCESS_INSPECTION_FAILED) {
          throw new Error(
            'Could not inspect processes to verify the existing Chrome; ' +
            'refusing to spawn a duplicate. Check that ps/wmic is available.'
          );
        }

        if (identity) {
          const alive = await isPortAlive(CHROME_DEBUG_HOST, identity.port);
          if (alive) {
            const idleExpired = lifetime.mode === 'idle' && isIdleExpired(
              meta, Date.now(), lifetime.idleMs, metaEntry.mtimeMs
            );
            // In session mode, a Chrome on a profile we hold the lock for but
            // did not start is an orphan from a dead MCP. Replace it rather
            // than adopting a previous session's browser.
            const metaPolicy = metaLifetime(meta);
            const sessionOrphan = lifetime.mode === 'session' &&
              metaPolicy.mode === 'session' &&
              !state.chromeOwned &&
              !!state._profileLockPath;
            if (!idleExpired && !sessionOrphan) {
              state.activePort = identity.port;
              state.chromeEverActive = true;
              touchProfileMeta({ ...meta, port: identity.port, pid: identity.pid });
              console.error(`Reconnected to existing Chrome (port: ${identity.port}, PID: ${identity.pid}, profile: ${state.chromeProfileName})`);
              return false; // reconnected — no new Chrome spawned
            }

            // Terminate the verified managed browser and fall through to a
            // fresh spawn. If an idle Chrome will not die, reconnect instead
            // of spawning a second one; a session orphan is an error because
            // silently adopting a dead session's browser is worse.
            const killed = await terminatePid(identity.pid);
            if (!killed) {
              if (sessionOrphan) {
                throw new Error(`Orphaned Chrome (pid ${identity.pid}) could not be terminated`);
              }
              state.activePort = identity.port;
              state.chromeEverActive = true;
              touchProfileMeta(meta);
              console.error(`Idle Chrome (pid ${identity.pid}) did not exit; reconnecting instead of replacing it`);
              return false;
            }
            clearMetaIfUnchanged(metaEntry);
            state.chromeProcess = null;
          } else {
            // Managed process exists but CDP is not answering. Terminate it so
            // the respawn below does not race a wedged instance for the profile.
            const killed = await terminatePid(identity.pid);
            if (!killed) {
              throw new Error(`Chrome (pid ${identity.pid}) is not responding and could not be terminated`);
            }
            clearMetaIfUnchanged(metaEntry);
            state.chromeProcess = null;
          }
        } else {
          // meta.json points at something that is not our managed Chrome
          // (stale port reuse, a human's browser, or a dead entry). Never
          // signal it; just drop the stale record.
          clearMetaIfUnchanged(metaEntry);
        }
      }

      // --- Step 1.5: Adopt an orphan Chrome that holds our profile lock ---
      // A previous MCP session may have exited without cleanup. Resolve by
      // exact profile identity; never adopt whatever happens to hold a port.
      const orphanInfo = resolveProfileChrome(state.chromeProfileName);
      if (orphanInfo === PROCESS_INSPECTION_FAILED) {
        throw new Error(
          'Could not inspect processes to look for an existing Chrome; ' +
          'refusing to spawn a duplicate. Check that ps/wmic is available.'
        );
      }
      if (orphanInfo && await isPortAlive(CHROME_DEBUG_HOST, orphanInfo.port, orphanInfo.pid)) {
        const metaPolicy = metaLifetime(readProfileMeta(state.chromeProfileName));
        const sessionOrphan = lifetime.mode === 'session' &&
          metaPolicy.mode === 'session' &&
          !state.chromeOwned &&
          !!state._profileLockPath;
        if (sessionOrphan) {
          const killed = await terminatePid(orphanInfo.pid);
          if (!killed) {
            throw new Error(`Orphaned Chrome (pid ${orphanInfo.pid}) could not be terminated`);
          }
          // Fall through to a fresh spawn; Step 5 overwrites any stale meta.
        } else {
          state.activePort = orphanInfo.port;
          state.chromeEverActive = true;
          state.chromeOwned = !!state._profileLockPath;
          // Persist meta.json so subsequent runs hit Step 1 directly. Include
          // timestamps so the idle reaper can age this browser later.
          const now = new Date().toISOString();
writeProfileMeta(state.chromeProfileName, {
          port: orphanInfo.port,
          pid: orphanInfo.pid,
          profileName: state.chromeProfileName,
          userDataDir: getChromeProfileDir(state.chromeProfileName),
          startedAt: now,
          lastUsedAt: now,
          lifetime: lifetime.mode,
          idleMs: lifetime.idleMs,
        });
          console.error(`Adopted orphan Chrome (port: ${orphanInfo.port}, PID: ${orphanInfo.pid}, profile: ${state.chromeProfileName})`);
          return false; // adopted — no new Chrome spawned
        }
      }
    }

    // --- Step 2: Choose a port ---
    // Priority: explicit port param > CHROME_WS_PORT env var > dynamic allocation.
    const HAS_ENV_PORT = process.env.CHROME_WS_PORT !== undefined;
    let chosenPort;
    if (port) {
      chosenPort = port;
    } else if (HAS_ENV_PORT) {
      chosenPort = CHROME_DEBUG_PORT; // already parsed from env by host-override.js
    } else {
      chosenPort = await findAvailablePort();
    }

    // --- Step 3: Find Chrome binary ---
    const chromePaths = {
      darwin: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium'
      ],
      linux: [
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium'
      ],
      win32: [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
      ]
    };

    const platform = os.platform();
    const paths = chromePaths[platform] || [];

    // CHROME_WS_BROWSER overrides auto-detection (documented in README.md /
    // COMMANDLINE-USAGE.md, already honored by the chrome-ws CLI) — this path
    // is what the MCP `use_browser` tool actually runs, so it needs the same.
    // A stale or mistyped override would otherwise be spawned as-is, surfacing as
    // an opaque "Chrome did not become ready" timeout, so fall back to
    // auto-detection when the path does not exist.
    let chromePath = process.env.CHROME_WS_BROWSER;
    if (chromePath && !existsSync(chromePath)) {
      console.error(`CHROME_WS_BROWSER is set to ${chromePath} but no file exists there; falling back to auto-detection`);
      chromePath = null;
    }
    if (!chromePath) {
      for (const path of paths) {
        if (existsSync(path)) {
          chromePath = path;
          break;
        }
      }
    }

    if (!chromePath) {
      const overrideNote = process.env.CHROME_WS_BROWSER
        ? ` (CHROME_WS_BROWSER=${process.env.CHROME_WS_BROWSER} does not exist)`
        : '';
      throw new Error(`Chrome not found. Searched: ${paths.join(', ')}${overrideNote}`);
    }

    // Persistent profile directory (re-used across sessions).
    if (!state.chromeUserDataDir) {
      state.chromeUserDataDir = getChromeProfileDir(state.chromeProfileName);
      mkdirSync(state.chromeUserDataDir, { recursive: true });
    }

    // --- Step 4: Launch Chrome with the chosen port ---
    const args = buildChromeArgs({
      chosenPort,
      chromeUserDataDir: state.chromeUserDataDir,
      chromeHeadless: state.chromeHeadless,
    });

    // Session lifetime wants Chrome in the MCP's process group so group-directed
    // teardown reaches it; shutdownChrome kills it explicitly too. Idle and
    // persistent lifetimes must survive MCP exit for reconnect, so Chrome gets
    // its own process group (and stdio is ignored + unref'd below).
    const proc = spawn(chromePath, args, {
      detached: lifetime.mode !== 'session',
      stdio: 'ignore'
    });

    proc.unref();
    state.chromeProcess = proc;
    state.activePort = chosenPort;
    // Mark ownership before the readiness wait so a shutdown during startup
    // still reaps the Chrome we just spawned.
    state.chromeEverActive = true;
    state.chromeOwned = true;

    // Clear the handle if Chrome exits on its own after launch.
    proc.on('exit', () => {
      if (state.chromeProcess === proc) {
        state.chromeProcess = null;
      }
    });

    // Spawn failures (EACCES, EISDIR — e.g. CHROME_WS_BROWSER pointing at the
    // .app bundle instead of the inner binary) arrive as an async 'error'
    // event; without a listener that's an uncaught exception that kills the
    // whole server. Capture it and fail the launch below.
    let spawnError = null;
    proc.on('error', (err) => {
      spawnError = err;
      if (state.chromeProcess === proc) {
        state.chromeProcess = null;
        state.chromeEverActive = false;
        state.chromeOwned = false;
      }
    });

    // Poll until Chrome's debug port is accepting connections (or 15s timeout).
    const POLL_INTERVAL_MS = 200;
    const POLL_TIMEOUT_MS = 15000;
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (spawnError) {
        throw new Error(`Failed to launch Chrome (${chromePath}): ${spawnError.message}`);
      }
      if (await isPortAlive(CHROME_DEBUG_HOST, chosenPort)) break;
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    if (spawnError) {
      throw new Error(`Failed to launch Chrome (${chromePath}): ${spawnError.message}`);
    }
    if (!(await isPortAlive(CHROME_DEBUG_HOST, chosenPort))) {
      state.chromeProcess = null;
      throw new Error(`Chrome did not become ready on port ${chosenPort} within ${POLL_TIMEOUT_MS}ms`);
    }

    // --- Step 5: Persist port assignment in meta.json ---
    const startedAt = new Date().toISOString();
    writeProfileMeta(state.chromeProfileName, {
      port: chosenPort,
      pid: proc.pid,
      headless: state.chromeHeadless,
      profileName: state.chromeProfileName,
      userDataDir: state.chromeUserDataDir,
      startedAt,
      lastUsedAt: startedAt,
      lifetime: lifetime.mode,
      idleMs: lifetime.idleMs
    });

    const mode = state.chromeHeadless ? 'headless' : 'headed';
    console.error(`Chrome started in ${mode} mode (PID: ${proc.pid}, port: ${chosenPort}, profile: ${state.chromeProfileName})`);
    return true; // new Chrome was spawned
  }

  async function closeBridge() {
    if (!state.browserSession) return;
    // Race against a short timeout — don't let a hung close block SIGTERM.
    await Promise.race([
      Promise.resolve().then(() => state.browserSession.close()).catch(() => {}),
      new Promise((r) => setTimeout(r, 500)),
    ]);
  }

  async function killChrome() {
    await closeBridge();
    let pidToKill = null;
    let metaEntry = null;

    if (state.chromeProcess && state.chromeProcess.pid) {
      // We spawned it. Trust the handle unless it was explicitly marked as
      // not ours (reconnect/adopt paths never set chromeProcess).
      if (state.chromeOwned !== false) {
        pidToKill = state.chromeProcess.pid;
      } else {
        state.chromeProcess = null;
      }
    } else {
      // Reconnected/adopted/shared: resolve the managed Chrome by exact
      // profile identity. Never signal whatever happens to hold the port.
      const meta = readProfileMeta(state.chromeProfileName);
      const identity = resolveProfileChrome(state.chromeProfileName, {
        hintPid: meta && meta.pid,
        hintPort: state.activePort || (meta && meta.port),
      });
      if (identity === PROCESS_INSPECTION_FAILED) {
        state.resetBridge?.();
        throw new Error(
          'Could not inspect processes to identify the managed Chrome; ' +
          'refusing to kill anything. Check that ps/wmic is available.'
        );
      }
      if (identity) {
        pidToKill = identity.pid;
        if (meta) {
          metaEntry = {
            profileName: state.chromeProfileName,
            meta,
            mtimeMs: getMetaMtimeMs(state.chromeProfileName),
          };
        }
      }
    }

    if (pidToKill === null) {
      // Nothing managed to kill. Clear stale meta so other sessions don't
      // think there's a Chrome here, but never touch an unmanaged process.
      clearProfileMeta(state.chromeProfileName);
      state.chromeProcess = null;
      state.activePort = CHROME_DEBUG_PORT;
      state.chromeEverActive = false;
      state.chromeOwned = false;
      state.resetBridge?.();
      return true;
    }

    let killed = false;
    try {
      // Try graceful shutdown via CDP first, but bound it: a wedged endpoint
      // must not consume the whole shutdown budget before SIGTERM.
      await Promise.race([
        Promise.resolve().then(() => chromeHttp('/json/close', 'GET')).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);
      killed = await terminatePid(pidToKill, { termWaitMs: 1000, killWaitMs: 500 });
      if (!killed) {
        console.error(`Chrome (pid ${pidToKill}) did not exit after SIGKILL`);
      }
    } catch (e) {
      console.error(`Error killing Chrome: ${e.message}`);
    }

    if (killed || !isProcessForProfile(pidToKill, getChromeProfileDir(state.chromeProfileName))) {
      if (metaEntry) clearMetaIfUnchanged(metaEntry);
      else clearProfileMeta(state.chromeProfileName);
      state.chromeProcess = null;
      state.activePort = CHROME_DEBUG_PORT;
      state.chromeEverActive = false;
      state.chromeOwned = false;
      state.resetBridge?.();
      return true;
    }

    // Still alive and still our Chrome: keep meta so the next session can
    // retry or reconnect instead of leaking an untracked browser.
    state.chromeProcess = null;
    state.resetBridge?.();
    throw new Error(`Chrome (pid ${pidToKill}) did not exit`);
  }

  // Switch headless/headed by killing and restarting Chrome on the same port,
  // then reopening any non-blank tabs that were open. Pages re-request via GET,
  // so POST-based state is lost — this is a deliberate trade-off documented in
  // the showBrowser/hideBrowser return strings.
  async function restartInMode({ targetHeadless, alreadyMessage, doneMessage }) {
    // Only skip the restart if Chrome is actually running in the desired mode.
    // After an external kill the mode flag may be stale, so cross-check with
    // an actual liveness probe before returning the "already X" short-circuit.
    if (state.chromeHeadless === targetHeadless) {
      const chromeAlive = state.activePort
        ? await isPortAlive(CHROME_DEBUG_HOST, state.activePort)
        : false;
      if (chromeAlive) {
        return alreadyMessage;
      }
      // Chrome is dead despite matching mode flag — fall through and restart.
    }

    const transition = targetHeadless ? 'headless mode (hiding browser window)' : 'headed mode (browser window will be visible)';
    console.error(`Switching to ${transition}...`);
    console.error('WARNING: This will restart Chrome and lose any POST-based page state');

    let currentTabs = [];
    try {
      const tabs = await getTabs();
      currentTabs = tabs.map(t => t.url).filter(url => url && url !== 'about:blank');
    } catch (_e) {
      // Chrome not running — nothing to capture.
    }

    await killChrome();
    // killChrome() resets state.activePort to CHROME_DEBUG_PORT; use that
    // reset value rather than a pre-kill snapshot which may carry a wedged port.
    await startChrome(targetHeadless, null, null);

    if (currentTabs.length > 0) {
      console.error(`Reopening ${currentTabs.length} tab(s)...`);
      for (const url of currentTabs) {
        try {
          await newTab(url);
        } catch (e) {
          console.error(`Failed to reopen ${url}: ${e.message}`);
        }
      }
    }

    return doneMessage;
  }

  async function showBrowser() {
    return restartInMode({
      targetHeadless: false,
      alreadyMessage: 'Browser is already visible',
      doneMessage: 'Browser window is now visible. Note: Pages were reloaded via GET requests.',
    });
  }

  async function hideBrowser() {
    return restartInMode({
      targetHeadless: true,
      alreadyMessage: 'Browser is already in headless mode',
      doneMessage: 'Browser is now in headless mode. Note: Pages were reloaded via GET requests.',
    });
  }

  async function getBrowserMode() {
    // If we spawned Chrome ourselves, trust the handle and report directly.
    // killChrome/exit handlers clear chromeProcess, so a non-null handle is
    // the strongest signal that Chrome is alive.
    let running, pid;
    if (state.chromeProcess) {
      running = true;
      pid = state.chromeProcess.pid;
    } else {
      // Bridge reconnected to a Chrome we didn't spawn — either via
      // meta.json (prior MCP session left it running) or orphan adoption.
      // state.chromeProcess is null but state.activePort is set and the
      // CDP works. Resolve the pid from meta.json or port scan, then
      // verify Chrome is actually answering on activePort.
      const meta = readProfileMeta(state.chromeProfileName);
      pid = (meta && meta.pid) ? meta.pid : (state.activePort ? findPidOnPort(state.activePort) : null);
      running = state.activePort
        ? await isPortAlive(CHROME_DEBUG_HOST, state.activePort, pid)
        : false;
      if (!running) pid = null;
    }

    // Always report the configured profile/profileDir/port so the caller knows
    // what would happen on next start, regardless of whether Chrome is running.
    // When stopped, chromeUserDataDir may be null (not yet derived); derive it
    // lazily from the profile name so the response is always informative.
    const profileDir = state.chromeUserDataDir ?? getChromeProfileDir(state.chromeProfileName);
    return {
      headless: state.chromeHeadless,
      mode: state.chromeHeadless ? 'headless' : 'headed',
      running,
      pid,
      port: state.activePort,
      profile: state.chromeProfileName,
      profileDir,
    };
  }

  function getChromePid() {
    return state.chromeProcess ? state.chromeProcess.pid : null;
  }

  function getActivePort() {
    return state.activePort;
  }

  function getProfileName() {
    return state.chromeProfileName;
  }

  function setProfileName(profileName) {
    if (!/^[a-zA-Z0-9_-]+$/.test(profileName)) {
      throw new Error('Invalid profile name. Only alphanumeric characters, hyphens, and underscores are allowed.');
    }
    if (state.chromeProcess) {
      throw new Error('Cannot change profile while Chrome is running. Kill Chrome first.');
    }
    // An explicit set_profile is the user opting OUT of auto-disambiguation:
    // they want to share Chrome with another process that uses this exact
    // name. Release whatever default-slot lock we already hold (if any), set
    // the flag so ensureProfileLock() takes the explicit path next time, and
    // forget the previous lock path.
    if (state._profileLockPath) {
      profileLock.release(state._profileLockPath);
      state._profileLockPath = null;
    }
    state._profileExplicit = true;
    state.chromeProfileName = profileName;
    state.chromeUserDataDir = null; // Reset so next startChrome() uses new profile
    state.activePort = CHROME_DEBUG_PORT; // Reset so a prior rotated port doesn't carry forward
    return `Profile set to: ${profileName}`;
  }

  return {
    startChrome,
    killChrome,
    showBrowser,
    hideBrowser,
    getBrowserMode,
    getChromePid,
    getActivePort,
    getProfileName,
    setProfileName,
    shutdownChrome,
    reapIdleChromes,
  };
}

module.exports = { attachChromeProcess, terminatePid, shutdownAllSessions };
