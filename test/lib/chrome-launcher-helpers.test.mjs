import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const {
  PORT_RANGE_START,
  PORT_RANGE_END,
  buildChromeArgs,
  getXdgCacheHome,
  getChromeProfileDir,
  findPidOnPort,
  findOrphanChromeForProfile,
  parseOrphanChromeFromPs,
  parseWmicRecords,
  findWmicOrphan,
  listManagedChromes,
  readProfileMeta,
  writeProfileMeta,
  isPortAlive,
  PROCESS_INSPECTION_FAILED,
  isProcessForProfile,
  isManagedProfileDir,
  getManagedProfilesRoot,
  resolveProfileChrome,
  isPortFree,
  portFreeFromProbes,
  sandboxDisableNeeded,
} = require('../../skills/browsing/lib/chrome-launcher-helpers.js');

function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('parseOrphanChromeFromPs', () => {
  const linuxProfile = '/home/jesse/.cache/superpowers/browser-profiles/superpowers-chrome';
  const linuxMain = 'jesse     2922814  0.1  0.5 123456 78901 ?        Sl   Dec07   5:00 /opt/google/chrome/chrome --remote-debugging-port=9222 --user-data-dir=/home/jesse/.cache/superpowers/browser-profiles/superpowers-chrome --no-first-run --no-default-browser-check';
  const linuxRenderer = 'jesse      155337  0.0  0.1 123456 78901 ?        Sl   18:22   0:00 /opt/google/chrome/chrome --type=renderer --crashpad-handler-pid=2923175 --user-data-dir=/home/jesse/.cache/superpowers/browser-profiles/superpowers-chrome --remote-debugging-port=9222';
  const linuxZygote = 'jesse      2923195  0.0  0.0 123456 78901 ?        S    Dec07   0:00 /opt/google/chrome/chrome --type=zygote --user-data-dir=/home/jesse/.cache/superpowers/browser-profiles/superpowers-chrome --remote-debugging-port=9222';

  it('returns pid and port for the main browser process', () => {
    assert.deepEqual(
      parseOrphanChromeFromPs(linuxMain, linuxProfile, 'linux'),
      { pid: 2922814, port: 9222 }
    );
  });

  it('skips renderer and zygote children, which inherit both flags', () => {
    assert.equal(parseOrphanChromeFromPs(linuxRenderer, linuxProfile, 'linux'), null);
    assert.equal(parseOrphanChromeFromPs(linuxZygote, linuxProfile, 'linux'), null);
  });

  it('finds the main process even when a renderer appears first', () => {
    const output = `${linuxRenderer}\n${linuxMain}`;
    assert.deepEqual(
      parseOrphanChromeFromPs(output, linuxProfile, 'linux'),
      { pid: 2922814, port: 9222 }
    );
  });

  it('does not match a profile whose name is a prefix of another', () => {
    const otherProfileLine = linuxMain.replace(
      '--user-data-dir=/home/jesse/.cache/superpowers/browser-profiles/superpowers-chrome ',
      '--user-data-dir=/home/jesse/.cache/superpowers/browser-profiles/superpowers-chrome-4 '
    );
    assert.equal(parseOrphanChromeFromPs(otherProfileLine, linuxProfile, 'linux'), null);
  });

  it('treats regex metacharacters in the profile path literally', () => {
    const oddProfile = '/tmp/a+b(1)/profile';
    const line = `user 4242 0.0 0.0 1 1 ? S 00:00 0:00 /opt/google/chrome/chrome --remote-debugging-port=9333 --user-data-dir=${oddProfile} --no-first-run`;
    assert.deepEqual(
      parseOrphanChromeFromPs(line, oddProfile, 'linux'),
      { pid: 4242, port: 9333 }
    );
    // A path that merely matches the unescaped regex must not match.
    const decoy = '/tmp/aaab1/profile';
    assert.equal(parseOrphanChromeFromPs(line, decoy, 'linux'), null);
  });

  it('skips macOS Chrome Helper processes', () => {
    const macProfile = '/Users/jesse/Library/Caches/superpowers/browser-profiles/superpowers-chrome';
    const helper = `jesse 777 0.0 0.1 1 1 ? S 00:00 0:00 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper --type=renderer --user-data-dir=${macProfile} --remote-debugging-port=9222`;
    assert.equal(parseOrphanChromeFromPs(helper, macProfile, 'darwin'), null);
    const main = `jesse 700 0.0 0.1 1 1 ? S 00:00 0:00 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222 --user-data-dir=${macProfile}`;
    assert.deepEqual(parseOrphanChromeFromPs(main, macProfile, 'darwin'), { pid: 700, port: 9222 });
  });

  it('parses real multi-line wmic records and skips typed children', () => {
    const winProfile = 'C:\\Users\\jesse\\AppData\\Local\\superpowers\\browser-profiles\\superpowers-chrome';
    const mainCommand = `chrome.exe --remote-debugging-port=9222 --user-data-dir=${winProfile} --no-first-run`;
    const rendererCommand = `chrome.exe --type=renderer --remote-debugging-port=9222 --user-data-dir=${winProfile}`;
    const output = [
      '',
      `CommandLine=${mainCommand}`,
      'ProcessId=4321',
      '',
      `CommandLine=${rendererCommand}`,
      'ProcessId=4322',
      '',
    ].join('\r\n');

    assert.deepEqual(parseWmicRecords(output), [
      { pid: 4321, commandLine: mainCommand },
      { pid: 4322, commandLine: rendererCommand },
    ]);
    assert.deepEqual(findWmicOrphan(output, winProfile), { pid: 4321, port: 9222 });
    assert.equal(findWmicOrphan(output, `${winProfile}-4`), null);
  });

  it('returns null when no process matches', () => {
    assert.equal(parseOrphanChromeFromPs(linuxMain, '/no/such/profile', 'linux'), null);
    assert.equal(parseOrphanChromeFromPs('', linuxProfile, 'linux'), null);
  });
});

describe('meta file hardening', () => {
  it('ignores a symlinked meta and replaces it on write without touching the target', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const prev = process.env.XDG_CACHE_HOME;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-symlink-'));
    process.env.XDG_CACHE_HOME = temp;
    try {
      const profile = 'symlink-test';
      const metaPath = path.join(temp, 'superpowers', 'browser-profiles', `${profile}.meta.json`);
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      const target = path.join(temp, 'target.json');
      fs.writeFileSync(target, '{"port":1111}');
      fs.symlinkSync(target, metaPath);
      // Pre-plant the old predictable temp path too. The writer must not use it.
      const predictableTmp = `${metaPath}.${process.pid}.tmp`;
      fs.symlinkSync(target, predictableTmp);

      assert.equal(readProfileMeta(profile), null);
      writeProfileMeta(profile, { port: 2222 });

      assert.equal(fs.readFileSync(target, 'utf8'), '{"port":1111}',
        'write must not follow either symlink');
      assert.equal(fs.lstatSync(metaPath).isSymbolicLink(), false);
      assert.equal(fs.lstatSync(predictableTmp).isSymbolicLink(), true,
        'predictable temp path must be left untouched');
      assert.deepEqual(readProfileMeta(profile), { port: 2222 });
    } finally {
      if (prev === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prev;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('listManagedChromes', () => {
  it('returns only marker-launched Chromes with managed profile dirs', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const prev = process.env.XDG_CACHE_HOME;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-chromes-'));
    process.env.XDG_CACHE_HOME = temp;
    try {
      const root = path.join(temp, 'superpowers', 'browser-profiles');
      const markedDir = path.join(root, 'marked');
      const unmarkedDir = path.join(root, 'unmarked');
      fs.mkdirSync(markedDir, { recursive: true });
      fs.mkdirSync(unmarkedDir, { recursive: true });
      const psOutput = [
        `user 100 0.0 0.1 1 1 ? S 00:00 0:00 /opt/google/chrome/chrome --remote-debugging-port=9301 --user-data-dir=${markedDir} --superpowers-chrome-managed`,
        `user 101 0.0 0.1 1 1 ? S 00:00 0:00 /opt/google/chrome/chrome --remote-debugging-port=9302 --user-data-dir=${unmarkedDir}`,
        `user 102 0.0 0.1 1 1 ? S 00:00 0:00 /opt/google/chrome/chrome --type=renderer --user-data-dir=${markedDir} --superpowers-chrome-managed`,
      ].join('\n');

      const realCp = require('child_process');
      const origCp = require.cache['child_process'];
      require.cache['child_process'] = {
        id: 'child_process', filename: 'child_process', loaded: true,
        exports: {
          ...realCp,
          execSync: () => psOutput,
          execFileSync: () => { throw new Error('lsof unavailable'); },
        },
      };
      try {
        withPlatform('darwin', () => {
          assert.deepEqual(listManagedChromes(), [
            { profileName: 'marked', pid: 100, port: 9301 },
          ]);
        });
      } finally {
        if (origCp) require.cache['child_process'] = origCp;
        else delete require.cache['child_process'];
      }
    } finally {
      if (prev === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prev;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('isManagedProfileDir', () => {
  it('accepts profiles inside the managed root only', () => {
    const root = getManagedProfilesRoot();
    assert.equal(isManagedProfileDir(`${root}/superpowers-chrome`), true);
    assert.equal(isManagedProfileDir(`${root}/superpowers-chrome-4`), true);
    assert.equal(isManagedProfileDir(`${root}-evil/superpowers-chrome`), false);
    assert.equal(isManagedProfileDir(`${root}/..`), false);
    assert.equal(isManagedProfileDir('/tmp/elsewhere'), false);
  });
});

describe('isProcessForProfile', () => {
  it('recognizes a real process whose command line carries the exact profile', async () => {
    const { spawn } = require('child_process');
    const profileDir = '/tmp/identity-profile-x';
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)', '--', `--user-data-dir=${profileDir}`], {
      stdio: 'ignore',
    });
    try {
      assert.equal(isProcessForProfile(child.pid, profileDir), true);
      assert.equal(isProcessForProfile(child.pid, '/tmp/identity-profile'), false);
      assert.equal(isProcessForProfile(process.pid, profileDir), false);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('process inspection failures', () => {
  function withFakePs(fakeExecFileSync, fn) {
    const realCp = require('child_process');
    const origCp = require.cache['child_process'];
    require.cache['child_process'] = {
      id: 'child_process', filename: 'child_process', loaded: true,
      exports: { ...realCp, execFileSync: fakeExecFileSync },
    };
    try {
      return fn();
    } finally {
      if (origCp) require.cache['child_process'] = origCp;
      else delete require.cache['child_process'];
    }
  }

  it('isProcessForProfile reports inspection failure when ps is missing', () => {
    withFakePs(() => {
      const err = new Error('spawn ps ENOENT');
      err.code = 'ENOENT';
      throw err;
    }, () => {
      assert.equal(
        isProcessForProfile(1234, '/tmp/profile'),
        PROCESS_INSPECTION_FAILED
      );
    });
  });

  it('isProcessForProfile reports false when ps says the PID is gone', () => {
    withFakePs(() => {
      const err = new Error('ps exited 1');
      err.status = 1;
      err.stdout = '';
      throw err;
    }, () => {
      assert.equal(isProcessForProfile(1234, '/tmp/profile'), false);
    });
  });
});

describe('isPortAlive PID binding', () => {
  it('requires the expected PID to own the port when lsof is available', async () => {
    const http = require('http');
    const { spawn } = require('child_process');
    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ Browser: 'Fake/1.0' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
    try {
      assert.equal(await isPortAlive('127.0.0.1', port, process.pid), true);
      assert.equal(await isPortAlive('127.0.0.1', port, other.pid), false,
        'a live PID that does not own the port must not satisfy the check');
    } finally {
      other.kill('SIGKILL');
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('findOrphanChromeForProfile identity', () => {
  const profileDir = getChromeProfileDir('superpowers-chrome');
  const main = `jesse 2922814 0.1 0.5 123456 78901 ? Sl Dec07 5:00 /opt/google/chrome/chrome --remote-debugging-port=9222 --user-data-dir=${profileDir} --no-first-run`;
  const renderer = `jesse 155337 0.0 0.1 123456 78901 ? Sl 18:22 0:00 /opt/google/chrome/chrome --type=renderer --user-data-dir=${profileDir} --remote-debugging-port=9222`;
  const sibling = `jesse 3000000 0.1 0.5 123456 78901 ? Sl Dec07 5:00 /opt/google/chrome/chrome --remote-debugging-port=9223 --user-data-dir=${profileDir}-4 --no-first-run`;

  function withFakeProcessTable({ psOutput, listenerPid, psForPid = {} }, fn) {
    const realCp = require('child_process');
    const origCp = require.cache['child_process'];
    const prevXdgCacheHome = process.env.XDG_CACHE_HOME;
    let psScans = 0;
    require.cache['child_process'] = {
      id: 'child_process', filename: 'child_process', loaded: true,
      exports: {
        ...realCp,
        execSync: () => { psScans++; return psOutput; },
        execFileSync: (file, args) => {
          if (file === 'lsof') {
            if (listenerPid === null) throw new Error('lsof unavailable');
            return `${listenerPid}\n`;
          }
          if (file === 'ps') {
            const pid = Number(args[1]);
            return psForPid[pid] || '';
          }
          throw new Error(`unexpected execFileSync: ${file}`);
        },
      },
    };
    try {
      // os.platform() follows the process.platform stub, so pin the cache
      // root to keep the fixture's profile path stable across platforms.
      process.env.XDG_CACHE_HOME = getXdgCacheHome();
      return withPlatform('darwin', () => fn({ psScans: () => psScans }));
    } finally {
      if (prevXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdgCacheHome;
      if (origCp) require.cache['child_process'] = origCp;
      else delete require.cache['child_process'];
    }
  }

  it('returns the ps-matched main browser, not a renderer or prefix sibling', () => {
    withFakeProcessTable({ psOutput: `${renderer}\n${sibling}\n${main}`, listenerPid: 2922814 }, () => {
      assert.deepEqual(
        findOrphanChromeForProfile('superpowers-chrome'),
        { pid: 2922814, port: 9222 }
      );
    });
  });

  it('returns null when the port is owned by a different process', () => {
    withFakeProcessTable({ psOutput: main, listenerPid: 999999 }, () => {
      assert.equal(findOrphanChromeForProfile('superpowers-chrome'), null);
    });
  });

  it('falls back to the ps-matched browser when lsof is unavailable', () => {
    withFakeProcessTable({ psOutput: main, listenerPid: null }, () => {
      assert.deepEqual(
        findOrphanChromeForProfile('superpowers-chrome'),
        { pid: 2922814, port: 9222 }
      );
    });
  });

  it('resolveProfileChrome uses a verified hint without rescanning ps', () => {
    withFakeProcessTable({
      psOutput: main,
      listenerPid: 4242,
      psForPid: { 4242: `/opt/google/chrome/chrome --remote-debugging-port=9333 --user-data-dir=${profileDir}` },
    }, ({ psScans }) => {
      assert.deepEqual(
        resolveProfileChrome('superpowers-chrome', { hintPid: 4242, hintPort: 9333 }),
        { pid: 4242, port: 9333 }
      );
      assert.equal(psScans(), 0, 'verified hint must avoid a full ps scan');
    });
  });

  it('resolveProfileChrome rejects a verified process whose port was taken', () => {
    withFakeProcessTable({
      psOutput: main,
      listenerPid: 999999,
      psForPid: { 4242: `/opt/google/chrome/chrome --remote-debugging-port=9333 --user-data-dir=${profileDir}` },
    }, () => {
      assert.equal(
        resolveProfileChrome('superpowers-chrome', { hintPid: 4242, hintPort: 9333 }),
        null
      );
    });
  });

  it('resolveProfileChrome falls back to a full scan when the hint is not our Chrome', () => {
    withFakeProcessTable({
      psOutput: main,
      listenerPid: 2922814,
      psForPid: { 4242: '/usr/bin/some-other-program --user-data-dir=/tmp/other' },
    }, () => {
      assert.deepEqual(
        resolveProfileChrome('superpowers-chrome', { hintPid: 4242, hintPort: 9333 }),
        { pid: 2922814, port: 9222 }
      );
    });
  });
});

describe('chrome-launcher-helpers', () => {
  it('PORT_RANGE_START is 9222 (backward compat)', () => {
    assert.equal(PORT_RANGE_START, 9222);
    assert.ok(PORT_RANGE_END > PORT_RANGE_START);
  });

  it('buildChromeArgs includes the chosen port', () => {
    const args = buildChromeArgs({
      chosenPort: 9333,
      chromeUserDataDir: '/tmp/profile',
      chromeHeadless: false
    });
    assert.ok(args.includes('--remote-debugging-port=9333'));
    assert.ok(args.includes('--user-data-dir=/tmp/profile'));
    assert.ok(!args.includes('--headless=new'));
  });

  it('buildChromeArgs marks Chrome as managed by superpowers-chrome', () => {
    const args = buildChromeArgs({
      chosenPort: 9333,
      chromeUserDataDir: '/tmp/profile',
      chromeHeadless: true
    });
    assert.ok(args.includes('--superpowers-chrome-managed'));
  });

  it('buildChromeArgs adds --headless=new when chromeHeadless is true', () => {
    const args = buildChromeArgs({
      chosenPort: 9333,
      chromeUserDataDir: '/tmp/profile',
      chromeHeadless: true
    });
    assert.ok(args.includes('--headless=new'));
  });

  it('buildChromeArgs appends CHROME_EXTRA_ARGS tokens', () => {
    process.env.CHROME_EXTRA_ARGS = '--use-gl=angle --enable-foo';
    try {
      const args = buildChromeArgs({
        chosenPort: 9333,
        chromeUserDataDir: '/tmp/profile',
        chromeHeadless: false
      });
      assert.ok(args.includes('--use-gl=angle'));
      assert.ok(args.includes('--enable-foo'));
    } finally {
      delete process.env.CHROME_EXTRA_ARGS;
    }
  });

  it('sandboxDisableNeeded is true for root', () => {
    assert.equal(sandboxDisableNeeded({ uid: 0, dockerEnv: false, cgroup: null }), true);
  });

  it('sandboxDisableNeeded is true inside a container', () => {
    assert.equal(sandboxDisableNeeded({ uid: 501, dockerEnv: true, cgroup: null }), true);
    assert.equal(
      sandboxDisableNeeded({ uid: 501, dockerEnv: false, cgroup: '12:pids:/docker/abc123' }),
      true
    );
    assert.equal(
      sandboxDisableNeeded({ uid: 501, dockerEnv: false, cgroup: '1:name=systemd:/kubepods/pod9' }),
      true
    );
  });

  it('sandboxDisableNeeded is false for a normal user outside containers', () => {
    assert.equal(sandboxDisableNeeded({ uid: 501, dockerEnv: false, cgroup: null }), false);
    assert.equal(
      sandboxDisableNeeded({ uid: 501, dockerEnv: false, cgroup: '0::/init.scope' }),
      false
    );
  });

  it('buildChromeArgs keeps the sandbox unless noSandbox is needed', () => {
    const base = { chosenPort: 9333, chromeUserDataDir: '/tmp/profile', chromeHeadless: false };
    assert.ok(!buildChromeArgs({ ...base, noSandbox: false }).includes('--no-sandbox'),
      'sandbox stays on for normal users');
    assert.ok(buildChromeArgs({ ...base, noSandbox: true }).includes('--no-sandbox'),
      'sandbox disabled where it cannot work (root/container)');
    // Default follows environment detection.
    assert.equal(
      buildChromeArgs(base).includes('--no-sandbox'),
      sandboxDisableNeeded(),
      'default must follow sandboxDisableNeeded()'
    );
  });

  it('buildChromeArgs includes first-run suppression and automation flags', () => {
    const args = buildChromeArgs({
      chosenPort: 9333,
      chromeUserDataDir: '/tmp/profile',
      chromeHeadless: false
    });
    assert.ok(args.includes('--no-first-run'));
    assert.ok(args.includes('--no-default-browser-check'));
    assert.ok(args.includes('--disable-search-engine-choice-screen'));
    assert.ok(args.includes('--password-store=basic'));
    assert.ok(args.includes('--use-mock-keychain'));
    const disableFeatures = args.find(a => a.startsWith('--disable-features='));
    assert.ok(disableFeatures, '--disable-features flag must exist');
    assert.ok(disableFeatures.includes('Translate'), 'must disable Translate');
    assert.ok(disableFeatures.includes('OptimizationHints'), 'must disable OptimizationHints');
  });

  it('getXdgCacheHome returns a non-empty path', () => {
    const path = getXdgCacheHome();
    assert.equal(typeof path, 'string');
    assert.ok(path.length > 0);
  });

  it('getChromeProfileDir composes profile name into XDG path', () => {
    const dir = getChromeProfileDir('myprofile');
    assert.match(dir, /superpowers\/browser-profiles\/myprofile$/);
  });

  it('findPidOnPort returns null for an unbound port', async () => {
    const pid = await findPidOnPort(64999);
    assert.equal(pid, null);
  });

  it('findPidOnPort returns the current process PID for a port we bound', async () => {
    const net = await import('node:net');
    const server = net.default.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const pid = await findPidOnPort(port);
      assert.equal(typeof pid, 'number');
      assert.equal(pid, process.pid);
    } finally {
      server.close();
    }
  });

  it('findOrphanChromeForProfile returns null when no match', () => {
    const r = findOrphanChromeForProfile('definitely-nonexistent-profile-name-xyz');
    assert.equal(r, null);
  });

  // portFreeFromProbes: the pure decision over the IPv4 + IPv6 loopback bind
  // probes. The dual-stack check is a race-guard for hosts where Chrome may bind
  // ::1 only — but an UNAVAILABLE IPv6 loopback (e.g. a container with
  // net.ipv6.conf.lo.disable_ipv6=1) must not be mistaken for a port conflict.
  describe('portFreeFromProbes', () => {
    it('free when both IPv4 and IPv6 loopback are free', () => {
      assert.equal(portFreeFromProbes({ free: true }, { free: true }), true);
    });

    it('not free when IPv4 loopback is occupied', () => {
      assert.equal(portFreeFromProbes({ free: false, code: 'EADDRINUSE' }, { free: true }), false);
    });

    it('not free when IPv6 loopback is genuinely in use (race-guard preserved)', () => {
      assert.equal(
        portFreeFromProbes({ free: true }, { free: false, code: 'EADDRINUSE' }),
        false,
      );
    });

    it('FREE when IPv6 loopback is unavailable (EADDRNOTAVAIL) — not a port conflict', () => {
      // The bug: a container with IPv6 loopback disabled returns EADDRNOTAVAIL on
      // every ::1 bind, which made every port look occupied and Chrome never launch.
      assert.equal(
        portFreeFromProbes({ free: true }, { free: false, code: 'EADDRNOTAVAIL' }),
        true,
      );
    });

    it('FREE when the IPv6 address family is unsupported (EAFNOSUPPORT)', () => {
      assert.equal(
        portFreeFromProbes({ free: true }, { free: false, code: 'EAFNOSUPPORT' }),
        true,
      );
    });
  });

  it('isPortFree returns true for a free port and false for an occupied one (real binds)', async () => {
    const net = await import('node:net');
    // A high port we expect free.
    const probe = net.default.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    probe.close();
    await new Promise((resolve) => probe.once('close', resolve));
    assert.equal(await isPortFree(port), true);

    // Now occupy it on IPv4 loopback and re-probe.
    const holder = net.default.createServer();
    await new Promise((resolve) => holder.listen(port, '127.0.0.1', resolve));
    try {
      assert.equal(await isPortFree(port), false);
    } finally {
      holder.close();
    }
  });
});
