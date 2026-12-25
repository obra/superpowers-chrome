/**
 * Pure helpers used by the Chrome launcher: HTTP probing, profile path
 * resolution, meta.json read/write, port allocation, and Chrome flag list
 * construction. None of these touch session state — every input is passed
 * explicitly. Kept together because they share no dependency on the rest
 * of chrome-ws-lib.
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');

// Sentinel: process inspection failed (ps/wmic missing or errored). Callers
// must treat this as "unknown", not "no Chrome" — otherwise a transient ps
// failure clears valid meta and spawns a duplicate browser.
const PROCESS_INSPECTION_FAILED = Symbol.for('superpowers-chrome.PROCESS_INSPECTION_FAILED');

// HTTP request to Chrome's DevTools endpoint at an explicit host:port.
// Used for probing arbitrary ports before settling on activePort.
async function chromeHttpAt(host, port, urlPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const options = { hostname: host, port, path: urlPath, method };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (!data) { resolve({}); return; }
        try { resolve(JSON.parse(data)); }
        catch (_e) { resolve({ message: data }); }
      });
    });

    req.on('error', reject);
    req.end();
  });
}

function getXdgCacheHome() {
  if (process.env.XDG_CACHE_HOME) {
    return process.env.XDG_CACHE_HOME;
  }

  const platform = os.platform();
  const homeDir = os.homedir();

  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Caches');
  } else if (platform === 'win32') {
    return process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  } else {
    return path.join(homeDir, '.cache');
  }
}

function getChromeProfileDir(profileName = 'superpowers-chrome') {
  return path.join(getXdgCacheHome(), 'superpowers', 'browser-profiles', profileName);
}

function getManagedProfilesRoot() {
  return path.join(getXdgCacheHome(), 'superpowers', 'browser-profiles');
}

// Automatic lifecycle management is restricted to Chrome instances whose
// user-data-dir is a direct child of our managed profiles root. A browser the
// human launched with their own profile is never a candidate.
function isManagedProfileDir(profileDir) {
  const rel = path.relative(getManagedProfilesRoot(), profileDir);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

// --- Per-profile meta.json ---
//
// Each profile gets a sibling meta.json file next to its data directory:
//   ~/.cache/superpowers/browser-profiles/superpowers-chrome/       ← profile data
//   ~/.cache/superpowers/browser-profiles/superpowers-chrome.meta.json ← port/pid tracking
//
// Enables: reconnection across sessions, parallel Chrome instances per
// profile, and collision detection.

function getProfileMetaPath(profileName = 'superpowers-chrome') {
  return path.join(getXdgCacheHome(), 'superpowers', 'browser-profiles', `${profileName}.meta.json`);
}

function readProfileMeta(profileName = 'superpowers-chrome') {
  try {
    const metaPath = getProfileMetaPath(profileName);
    // Do not follow symlinks or block on FIFOs planted in a shared cache.
    if (!fs.lstatSync(metaPath).isFile()) return null;
    const data = fs.readFileSync(metaPath, 'utf8');
    return JSON.parse(data);
  } catch {
    return null;
  }
}

function writeProfileMeta(profileName, data) {
  const metaPath = getProfileMetaPath(profileName);
  fs.mkdirSync(path.dirname(metaPath), { recursive: true });
  // Write-then-rename so a symlink at metaPath is replaced, not followed. The
  // temp name is random so a shared-cache attacker cannot pre-plant a symlink
  // or FIFO at a predictable path and have our write follow/block on it.
  const tmpPath = `${metaPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmpPath, metaPath);
}

function clearProfileMeta(profileName) {
  try {
    fs.unlinkSync(getProfileMetaPath(profileName));
  } catch {
    // Already absent — nothing to do
  }
}

// Check if a port has a live Chrome DevTools instance, optionally verify PID.
async function isPortAlive(host, port, expectedPid = null) {
  try {
    const data = await chromeHttpAt(host, port, '/json/version');
    if (!data || !data.Browser) return false;
    if (expectedPid) {
      // A live PID is not enough: it must own this port. Otherwise a stale
      // meta.json with a recycled PID reconnects to someone else's Chrome.
      const listenerPid = findPidOnPort(port);
      if (listenerPid !== null) return listenerPid === Number(expectedPid);
      try { process.kill(expectedPid, 0); } // listener unidentified: fall back to existence
      catch { return false; }
    }
    return true;
  } catch {
    return false;
  }
}

// Probe whether a port is free (no listener) using a temporary TCP server.
// "Free" means free on BOTH IPv4 and IPv6 — Chrome may bind ::1 only on
// some macOS configurations, and a port bound on ::1 still appears free
// from a 127.0.0.1 probe. Without checking both, we'd start a second
// Chrome that races the first for the same port number on different
// stacks, with non-deterministic answers to /json HTTP requests.
function isPortFreeOn(host, port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    // Resolve with the OS error code so the caller can tell "port in use"
    // (EADDRINUSE) apart from "this loopback/address family isn't available
    // here at all" (EADDRNOTAVAIL / EAFNOSUPPORT) — very different signals.
    server.once('error', (err) => resolve({ free: false, code: err.code }));
    server.once('listening', () => { server.close(() => resolve({ free: true })); });
    server.listen(port, host);
  });
}

// Pure decision over the IPv4 and IPv6 loopback probe results. A port is free
// only if IPv4 loopback is free. The IPv6 probe is a race-guard for hosts where
// Chrome may bind ::1 only (some macOS configs) — but an UNAVAILABLE IPv6
// loopback (e.g. a container with net.ipv6.conf.lo.disable_ipv6=1, where every
// ::1 bind returns EADDRNOTAVAIL) is NOT a port conflict and must not veto the
// port. Only a genuine in-use signal on ::1 vetoes. Exported for testing.
function portFreeFromProbes(v4, v6) {
  if (!v4.free) return false;
  if (v6.free) return true;
  if (v6.code === 'EADDRNOTAVAIL' || v6.code === 'EAFNOSUPPORT') return true;
  return false;
}

async function isPortFree(port) {
  const v4 = await isPortFreeOn('127.0.0.1', port);
  if (!v4.free) return false;
  const v6 = await isPortFreeOn('::1', port);
  return portFreeFromProbes(v4, v6);
}

// Port range tried sequentially, starting at 9222 for backward compat.
const PORT_RANGE_START = 9222;
const PORT_RANGE_END = 12111;

// Find first available port in range. Defaults span the full PORT_RANGE.
async function findAvailablePort(start = PORT_RANGE_START, end = PORT_RANGE_END) {
  for (let port = start; port <= end; port++) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No available port in range ${start}-${end}`);
}

const LINUX_PROC_ROOT = '/proc';
const LINUX_SCAN_TIME_BUDGET_MS = 2000;
const LSOF_TIMEOUT_MS = 5000;

// Collect inodes of LISTEN sockets whose local port matches `portNum` from one
// /proc/net/tcp{,6} table. Ports are hex in these tables; state 0A is LISTEN.
function parseProcNetListenInodes(content, portNum) {
  const inodes = new Set();
  for (const line of content.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    if (fields[3].toUpperCase() !== '0A') continue;
    const localAddress = fields[1];
    const colon = localAddress.lastIndexOf(':');
    if (colon === -1) continue;
    if (parseInt(localAddress.slice(colon + 1), 16) !== portNum) continue;
    const inode = Number(fields[9]);
    if (Number.isInteger(inode) && inode > 0) inodes.add(inode);
  }
  return inodes;
}

function readProcListenInodes(portNum, procRoot) {
  const inodes = new Set();
  for (const table of ['tcp', 'tcp6']) {
    let content;
    try {
      content = fs.readFileSync(path.join(procRoot, 'net', table), 'utf8');
    } catch {
      continue;
    }
    for (const inode of parseProcNetListenInodes(content, portNum)) {
      inodes.add(inode);
    }
  }
  return inodes;
}

// Readlink-only fd scan: stat/open/access on an fd link target can block on a
// hung filesystem, while reading the /proc fd symlink itself never does.
function findPidOnPortLinux(portNum, {
  procRoot = LINUX_PROC_ROOT,
  timeBudgetMs = LINUX_SCAN_TIME_BUDGET_MS,
} = {}) {
  const deadline = Date.now() + timeBudgetMs;
  if (Date.now() >= deadline) return null;
  const inodes = readProcListenInodes(portNum, procRoot);
  if (inodes.size === 0) return null;

  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return null;
  }
  const pids = entries
    .filter((name) => /^[1-9]\d*$/.test(name))
    .map(Number)
    .sort((a, b) => a - b);

  for (const pid of pids) {
    if (Date.now() >= deadline) return null;
    const fdDir = path.join(procRoot, String(pid), 'fd');
    let fds;
    try {
      fds = fs.readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fd of fds) {
      if (Date.now() >= deadline) return null;
      let target;
      try {
        target = fs.readlinkSync(path.join(fdDir, fd));
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && inodes.has(Number(match[1]))) return pid;
    }
  }
  return null;
}

// Find the PID of the process holding `port`, or null if none.
// Linux reads /proc/socket links; macOS uses a time-bounded lsof; Windows uses
// netstat. Options are test seams; production calls pass only `port`.
// Returns null on any failure (parsing, missing tool, timeout, no listener).
function findPidOnPort(port, {
  procRoot = LINUX_PROC_ROOT,
  timeBudgetMs = LINUX_SCAN_TIME_BUDGET_MS,
  lsofCommand = 'lsof',
  lsofTimeoutMs = LSOF_TIMEOUT_MS,
} = {}) {
  // Guard against a non-numeric or out-of-range port before using it.
  const portNum = Number(port);
  if (!Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
    return null;
  }
  try {
    if (process.platform === 'linux') {
      return findPidOnPortLinux(portNum, { procRoot, timeBudgetMs });
    }
    const { execFileSync } = require('child_process');
    if (process.platform === 'darwin') {
      // argv form, no shell: the port can never be shell-interpreted.
      const out = execFileSync(lsofCommand, [`-ti:${portNum}`, '-sTCP:LISTEN'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: lsofTimeoutMs,
        killSignal: 'SIGKILL',
      }).trim();
      if (!out) return null;
      const first = out.split('\n')[0];
      const pid = parseInt(first, 10);
      return Number.isFinite(pid) ? pid : null;
    }
    if (process.platform === 'win32') {
      // execFileSync can't express the old `netstat -ano | findstr :PORT`
      // pipeline (pipes need a shell), so filter in JS instead: LISTENING
      // lines whose local-address column ends with exactly `:PORT`.
      const out = execFileSync('netstat', ['-ano'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const portSuffix = `:${portNum}`;
      const lines = out.split(/\r?\n/).filter(l => {
        if (!/LISTENING/i.test(l)) return false;
        const cols = l.trim().split(/\s+/);
        return cols.length >= 2 && cols[1].endsWith(portSuffix);
      });
      if (!lines.length) return null;
      const cols = lines[0].trim().split(/\s+/);
      const pid = parseInt(cols[cols.length - 1], 10);
      return Number.isFinite(pid) ? pid : null;
    }
  } catch (_e) {
    return null;
  }
  return null;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function commandLineMatchesProfile(commandLine, profileDir) {
  const profilePattern = new RegExp(
    `(?:^|\\s)--user-data-dir=${escapeRegExp(profileDir)}(?=\\s|$)`
  );
  const childTypePattern = /(?:^|\s)--type=/;
  return profilePattern.test(commandLine) && !childTypePattern.test(commandLine);
}

// Read a process's full command line. Returns null when the process is gone,
// or PROCESS_INSPECTION_FAILED when ps/wmic itself could not answer.
function readProcessCommandLine(pid) {
  const { execFileSync } = require('child_process');
  const pidNum = Number(pid);
  if (!Number.isInteger(pidNum) || pidNum <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'wmic',
        ['process', 'where', `ProcessId=${pidNum}`, 'get', 'CommandLine', '/value'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      const match = out.match(/^CommandLine=(.*)$/m);
      return match ? match[1].trim() || null : null;
    }
    const out = execFileSync('ps', ['-p', String(pidNum), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() || null;
  } catch (e) {
    // ps exits 1 with no output when the PID does not exist — a definitive
    // negative. A missing ps/wmic binary or any other failure is unknown.
    if (e && e.status === 1 && (!e.stdout || String(e.stdout).trim() === '')) {
      return null;
    }
    return PROCESS_INSPECTION_FAILED;
  }
}

// True when pid is a main (non --type=) Chrome process using exactly
// profileDir. This is the identity check every automatic kill/reconnect must
// pass, so a stale meta.json can never point us at a human's browser or an
// unrelated process that inherited the port. Returns
// PROCESS_INSPECTION_FAILED when the process table cannot be read.
function isProcessForProfile(pid, profileDir) {
  const commandLine = readProcessCommandLine(pid);
  if (commandLine === PROCESS_INSPECTION_FAILED) return PROCESS_INSPECTION_FAILED;
  if (!commandLine) return false;
  return commandLineMatchesProfile(commandLine, profileDir);
}

// Parse `ps auxw` (macOS/Linux) or `wmic process list full` (Windows) output
// for the MAIN browser process belonging to exactly `profileDir`.
//
// Two traps this avoids:
//   - Profile names are prefixes of each other: `superpowers-chrome` must not
//     match `superpowers-chrome-4`. The user-data-dir must be an exact token.
//   - Renderer/zygote/gpu/utility children inherit --user-data-dir and
//     --remote-debugging-port from the browser. Only the main process has no
//     --type= switch, so typed children are skipped.
function parseOrphanChromeFromPs(psOutput, profileDir, platform = process.platform, { requireMarker = false } = {}) {
  const userDataDirPattern = new RegExp(
    `(?:^|\\s)--user-data-dir=${escapeRegExp(profileDir)}(?=\\s|$)`
  );
  const childTypePattern = /(?:^|\s)--type=/;
  const markerPattern = /(?:^|\s)--superpowers-chrome-managed(?=\s|$)/;
  const portPattern = /(?:^|\s)--remote-debugging-port=(\d+)(?=\s|$)/;

  for (const line of psOutput.split('\n')) {
    if (!line.trim()) continue;
    if (platform === 'darwin' && line.includes('Chrome Helper')) continue;
    if (!userDataDirPattern.test(line)) continue;
    if (childTypePattern.test(line)) continue;
    if (requireMarker && !markerPattern.test(line)) continue;

    const portMatch = line.match(portPattern);
    if (!portMatch) continue;
    const port = parseInt(portMatch[1], 10);

    // PID: macOS/Linux ps is "USER PID ..."; Windows wmic is "ProcessId=..."
    // (or a leading numeric field).
    let pid;
    if (platform === 'win32') {
      const pidMatch = line.match(/ProcessId=(\d+)|^(\d+)\s/);
      if (pidMatch) pid = parseInt(pidMatch[1] || pidMatch[2], 10);
    } else {
      const fields = line.trim().split(/\s+/);
      if (fields.length >= 2) pid = parseInt(fields[1], 10);
    }

    if (Number.isFinite(pid) && Number.isFinite(port)) {
      return { pid, port };
    }
  }

  return null;
}

// `wmic process list full` prints one Key=Value property per line with a
// blank line between processes. CommandLine and ProcessId are never on the
// same line, so the line-oriented parser cannot be used for Windows.
function parseWmicRecords(output) {
  const records = [];
  let current = {};
  const flush = () => {
    const pid = Number(current.ProcessId);
    const commandLine = current.CommandLine || '';
    if (Number.isInteger(pid) && pid > 0 && commandLine) {
      records.push({ pid, commandLine });
    }
    current = {};
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { flush(); continue; }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    current[line.slice(0, eq)] = line.slice(eq + 1);
  }
  flush();
  return records;
}

function findWmicOrphan(output, profileDir, { requireMarker = false } = {}) {
  for (const { pid, commandLine } of parseWmicRecords(output)) {
    if (!commandLineMatchesProfile(commandLine, profileDir)) continue;
    if (requireMarker && !/(?:^|\s)--superpowers-chrome-managed(?=\s|$)/.test(commandLine)) continue;
    const portMatch = commandLine.match(/(?:^|\s)--remote-debugging-port=(\d+)(?=\s|$)/);
    if (!portMatch) continue;
    return { pid, port: parseInt(portMatch[1], 10) };
  }
  return null;
}

// Read the process table once. Returns { ok, output }; ok=false means the
// platform tool (ps/wmic) could not be run at all.
function readProcessList() {
  const { execSync } = require('child_process');
  try {
    if (process.platform === 'darwin' || process.platform === 'linux') {
      return {
        ok: true,
        output: execSync('ps auxw', {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        }),
      };
    }
    if (process.platform === 'win32') {
      return {
        ok: true,
        output: execSync('wmic process list full', {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore']
        }),
      };
    }
    return { ok: false, output: '' };
  } catch (_e) {
    return { ok: false, output: '' };
  }
}

// Scan running processes for a Chrome holding our profile's lock.
// Used to adopt orphan Chrome instances (meta.json missing/stale).
// Returns { pid, port } for the browser process, null when no match, or
// PROCESS_INSPECTION_FAILED when the process table could not be read.
function findOrphanChromeForProfile(profileName) {
  try {
    const profileDir = getChromeProfileDir(profileName);
    const processList = readProcessList();
    if (!processList.ok) return PROCESS_INSPECTION_FAILED;

    const found = process.platform === 'win32'
      ? findWmicOrphan(processList.output, profileDir)
      : parseOrphanChromeFromPs(processList.output, profileDir, process.platform);
    if (!found) return null;

    // The ps match is the identity. If the listener lookup can tell us who
    // owns the port, it must be the same process; otherwise the port was
    // reused and this Chrome is not the thing answering on it.
    const listenerPid = findPidOnPort(found.port);
    if (listenerPid !== null && listenerPid !== found.pid) return null;
    return found;
  } catch (_e) {
    return PROCESS_INSPECTION_FAILED;
  }
}

// Find every managed Chrome with a profile directory under the profiles root,
// whether or not it has a meta.json. Used to reap session-mode orphans that
// died before writing meta. Returns [] when the process table is unreadable.
function listManagedChromes() {
  const root = getManagedProfilesRoot();
  let names;
  try { names = fs.readdirSync(root); } catch (_e) { return []; }
  const processList = readProcessList();
  if (!processList.ok) return [];

  const chromes = [];
  for (const name of names) {
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) continue;
    const profileDir = getChromeProfileDir(name);
    const found = process.platform === 'win32'
      ? findWmicOrphan(processList.output, profileDir, { requireMarker: true })
      : parseOrphanChromeFromPs(processList.output, profileDir, process.platform, { requireMarker: true });
    if (!found) continue;
    const listenerPid = findPidOnPort(found.port);
    if (listenerPid !== null && listenerPid !== found.pid) continue;
    chromes.push({ profileName: name, pid: found.pid, port: found.port });
  }
  return chromes;
}

// Resolve the Chrome that belongs to profileName, or null. `hintPid`/`hintPort`
// come from meta.json and avoid a full ps scan when the recorded process is
// still the exact managed browser. Automatic kill/reconnect paths must use
// this rather than trusting meta.json or a port alone.
function resolveProfileChrome(profileName, { hintPid, hintPort } = {}) {
  const profileDir = getChromeProfileDir(profileName);
  if (!isManagedProfileDir(profileDir)) return null;

  const pid = Number(hintPid);
  const port = Number(hintPort);
  if (Number.isInteger(pid) && pid > 0 && Number.isInteger(port) && port > 0) {
    const hintIdentity = isProcessForProfile(pid, profileDir);
    if (hintIdentity === true) {
      // If the listener can be identified, it must be this same process.
      // Otherwise the meta port was reused by something else.
      const listenerPid = findPidOnPort(port);
      if (listenerPid === null || listenerPid === pid) return { pid, port };
      // The recorded port was reused. Fall through to a full scan so a
      // managed Chrome that moved to a different port can still be found.
    } else if (hintIdentity === PROCESS_INSPECTION_FAILED) {
      // Fall through to the full scan; if that also cannot inspect, the
      // sentinel propagates and callers refuse to guess.
    }
  }

  return findOrphanChromeForProfile(profileName);
}

// Chrome's sandbox cannot work as root, and usually not inside containers
// (no user namespaces), so --no-sandbox is required there. Everywhere else
// the sandbox stays on: this browser navigates to agent-chosen URLs, so
// exploit containment matters. Params are injectable for tests; defaults
// read the real environment.
function sandboxDisableNeeded({
  uid = (process.getuid ? process.getuid() : null),
  dockerEnv = fs.existsSync('/.dockerenv'),
  cgroup = readInitCgroup(),
} = {}) {
  if (uid === 0) return true;
  if (dockerEnv) return true;
  if (cgroup && /docker|kubepods|containerd|lxc/.test(cgroup)) return true;
  return false;
}

function readInitCgroup() {
  try {
    return fs.readFileSync('/proc/1/cgroup', 'utf8');
  } catch (_e) {
    return null; // not Linux, or unreadable — no container signal
  }
}

function buildChromeArgs({ chosenPort, chromeUserDataDir, chromeHeadless, noSandbox = sandboxDisableNeeded() }) {
  const args = [
    `--remote-debugging-port=${chosenPort}`,
    `--user-data-dir=${chromeUserDataDir}`,
    // Identifies this as a browser started by superpowers-chrome. Used only
    // to distinguish meta-less orphans we launched from a human's browser
    // that happens to use a managed profile directory.
    '--superpowers-chrome-managed',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-search-engine-choice-screen',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-breakpad',
    '--disable-client-side-phishing-detection',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-features=Translate,TranslateUI,OptimizationHints',
    '--disable-hang-monitor',
    '--disable-ipc-flooding-protection',
    '--disable-popup-blocking',
    '--disable-prompt-on-repost',
    '--disable-sync',
    '--force-color-profile=srgb',
    '--metrics-recording-only',
    '--safebrowsing-disable-auto-update',
    '--disable-blink-features=AutomationControlled'
  ];

  if (noSandbox) {
    args.push('--no-sandbox');
  }

  if (chromeHeadless) {
    args.push('--headless=new');
  }

  // CHROME_EXTRA_ARGS: whitespace-separated extra flags to append, e.g. for
  // software WebGL in headless containers:
  //   CHROME_EXTRA_ARGS="--use-gl=angle --use-angle=swiftshader-webgl --enable-unsafe-swiftshader"
  const extraArgs = process.env.CHROME_EXTRA_ARGS;
  if (extraArgs) {
    const tokens = extraArgs.split(/\s+/).filter(Boolean);
    args.push(...tokens);
  }

  return args;
}

module.exports = {
  PORT_RANGE_START,
  PORT_RANGE_END,
  chromeHttpAt,
  getXdgCacheHome,
  getChromeProfileDir,
  getProfileMetaPath,
  readProfileMeta,
  writeProfileMeta,
  clearProfileMeta,
  isPortAlive,
  isPortFree,
  portFreeFromProbes,
  findAvailablePort,
  findPidOnPort,
  findOrphanChromeForProfile,
  parseOrphanChromeFromPs,
  parseWmicRecords,
  findWmicOrphan,
  listManagedChromes,
  getManagedProfilesRoot,
  isManagedProfileDir,
  isProcessForProfile,
  resolveProfileChrome,
  PROCESS_INSPECTION_FAILED,
  buildChromeArgs,
  sandboxDisableNeeded,
};
