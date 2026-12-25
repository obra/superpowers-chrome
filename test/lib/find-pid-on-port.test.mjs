import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const require = createRequire(import.meta.url);
const { findPidOnPort } = require('../../skills/browsing/lib/chrome-launcher-helpers.js');

function withPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

// Linux lookups must never spawn a helper process; make any spawn attempt
// fail fast so a regression cannot hang or touch the host's process table.
function withBlockedChildProcess(fn) {
  const original = require.cache['child_process'];
  require.cache['child_process'] = {
    id: 'child_process',
    filename: 'child_process',
    loaded: true,
    exports: {
      execFileSync() { throw new Error('child_process spawn blocked in test'); },
      execSync() { throw new Error('child_process spawn blocked in test'); },
    },
  };
  try {
    return fn();
  } finally {
    if (original) require.cache['child_process'] = original;
    else delete require.cache['child_process'];
  }
}

function makeProcTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'find-pid-proc-'));
  fs.mkdirSync(path.join(root, 'net'), { recursive: true });
  return root;
}

function withProcTree(fn) {
  const root = makeProcTree();
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeNetTable(root, table, lines) {
  fs.writeFileSync(path.join(root, 'net', table), lines.length ? `${lines.join('\n')}\n` : '');
}

// One data row in /proc/net/tcp{,6}: local address, state, and socket inode.
function tcpLine({ localPort, inode, state = '0A', localAddress = '0100007F' }) {
  const portHex = localPort.toString(16).toUpperCase().padStart(4, '0');
  return `   0: ${localAddress}:${portHex} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 100 0 0 10 0`;
}

function addPid(root, pid, fdTargets) {
  const fdDir = path.join(root, String(pid), 'fd');
  fs.mkdirSync(fdDir, { recursive: true });
  fdTargets.forEach((target, index) => {
    fs.symlinkSync(target, path.join(fdDir, String(index)));
  });
}

function lookupLinux(root, port, options = {}) {
  return withPlatform('linux', () =>
    withBlockedChildProcess(() =>
      findPidOnPort(port, { procRoot: root, ...options })
    )
  );
}

describe('findPidOnPort Linux /proc lookup', () => {
  it('returns the pid owning the LISTEN socket on an IPv4 port', () => {
    withProcTree((root) => {
      writeNetTable(root, 'tcp', [
        tcpLine({ localPort: 9223, inode: 9999 }),
        tcpLine({ localPort: 9222, inode: 4242 }),
      ]);
      addPid(root, 111, ['socket:[9999]']);
      addPid(root, 2222, ['socket:[4242]']);
      assert.equal(lookupLinux(root, 9222), 2222);
    });
  });

  it('finds an IPv6-only listener in /proc/net/tcp6', () => {
    withProcTree((root) => {
      writeNetTable(root, 'tcp', [tcpLine({ localPort: 9223, inode: 1111 })]);
      writeNetTable(root, 'tcp6', [
        tcpLine({
          localAddress: '00000000000000000000000001000000',
          localPort: 9222,
          inode: 5555,
        }),
      ]);
      addPid(root, 111, ['socket:[1111]']);
      addPid(root, 7000, ['socket:[5555]']);
      assert.equal(lookupLinux(root, 9222), 7000);
    });
  });

  it('ignores a non-LISTEN socket bound to the same port', () => {
    withProcTree((root) => {
      writeNetTable(root, 'tcp', [
        tcpLine({ localPort: 9222, state: '01', inode: 3131 }),
      ]);
      addPid(root, 8000, ['socket:[3131]']);
      assert.equal(lookupLinux(root, 9222), null);
    });
  });

  it('returns null when no process listens on the port', () => {
    withProcTree((root) => {
      writeNetTable(root, 'tcp', [tcpLine({ localPort: 9223, inode: 3333 })]);
      addPid(root, 3000, ['socket:[3333]']);
      assert.equal(lookupLinux(root, 9222), null);
    });
  });

  it('resolves the pid when an fd link points at a dangling path', () => {
    withProcTree((root) => {
      writeNetTable(root, 'tcp', [tcpLine({ localPort: 9222, inode: 6767 })]);
      addPid(root, 4000, ['/nonexistent/dangling/target', 'socket:[6767]']);
      assert.equal(lookupLinux(root, 9222), 4000);
    });
  });

  it('skips process directories that vanish or cannot be read', () => {
    const root = makeProcTree();
    const unreadableFd = path.join(root, '1004', 'fd');
    try {
      writeNetTable(root, 'tcp', [tcpLine({ localPort: 9222, inode: 8888 })]);
      // Process directory whose fd directory is missing (vanished).
      fs.mkdirSync(path.join(root, '1001'), { recursive: true });
      // fd path is not a directory.
      fs.mkdirSync(path.join(root, '1002'), { recursive: true });
      fs.writeFileSync(path.join(root, '1002', 'fd'), '');
      // Numeric entry that is not a process directory.
      fs.writeFileSync(path.join(root, '1003'), '');
      // fd directory with no read permission (EACCES for non-root).
      fs.mkdirSync(unreadableFd, { recursive: true });
      fs.chmodSync(unreadableFd, 0o000);
      addPid(root, 5000, ['socket:[8888]']);
      assert.equal(lookupLinux(root, 9222), 5000);
    } finally {
      try { fs.chmodSync(unreadableFd, 0o700); } catch { /* ignore */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns null when the time budget is exceeded', () => {
    withProcTree((root) => {
      writeNetTable(root, 'tcp', [tcpLine({ localPort: 9222, inode: 2468 })]);
      addPid(root, 6000, ['socket:[2468]']);
      assert.equal(lookupLinux(root, 9222, { timeBudgetMs: 0 }), null);
    });
  });
});

describe('findPidOnPort lsof fallback timeout', () => {
  it('returns null when the lsof command does not exit within the bound', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-pid-lsof-'));
    const script = path.join(dir, 'lsof-hang');
    fs.writeFileSync(script, '#!/bin/sh\nexec sleep 5\n');
    fs.chmodSync(script, 0o755);
    try {
      const started = Date.now();
      const pid = withPlatform('darwin', () =>
        findPidOnPort(9222, { lsofCommand: script, lsofTimeoutMs: 200 })
      );
      const elapsed = Date.now() - started;
      assert.equal(pid, null);
      assert.ok(elapsed < 2000, `lookup did not respect its time bound (${elapsed}ms)`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
