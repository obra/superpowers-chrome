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
  isPortFree,
  portFreeFromProbes,
  sandboxDisableNeeded,
} = require('../../skills/browsing/lib/chrome-launcher-helpers.js');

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

  it('parses Windows wmic-style lines and skips typed children', () => {
    const winProfile = 'C:\\Users\\jesse\\AppData\\Local\\superpowers\\browser-profiles\\superpowers-chrome';
    const main = `chrome.exe --remote-debugging-port=9222 --user-data-dir=${winProfile} --no-first-run ProcessId=4321`;
    assert.deepEqual(parseOrphanChromeFromPs(main, winProfile, 'win32'), { pid: 4321, port: 9222 });
    const renderer = `chrome.exe --type=renderer --remote-debugging-port=9222 --user-data-dir=${winProfile} ProcessId=4322`;
    assert.equal(parseOrphanChromeFromPs(renderer, winProfile, 'win32'), null);
  });

  it('returns null when no process matches', () => {
    assert.equal(parseOrphanChromeFromPs(linuxMain, '/no/such/profile', 'linux'), null);
    assert.equal(parseOrphanChromeFromPs('', linuxProfile, 'linux'), null);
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
