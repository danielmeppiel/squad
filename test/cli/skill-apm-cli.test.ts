/**
 * apm CLI adapter unit tests — pure logic + child_process mocking.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

import {
  ApmCliError,
  MIN_APM_VERSION,
  parseVersion,
  compareVersions
} from '../../packages/squad-cli/src/cli/commands/skill/apm-cli.js';

describe('apm-cli adapter — pure helpers', () => {
  describe('parseVersion', () => {
    it.each([
      ['0.8.12', '0.8.12'],
      ['apm 0.8.12', '0.8.12'],
      ['apm version 1.0.0\n', '1.0.0'],
      ['12.34.56', '12.34.56']
    ])('parses %s -> %s', (input, expected) => {
      expect(parseVersion(input)).toBe(expected);
    });

    it('returns null when no version present', () => {
      expect(parseVersion('not a version string')).toBeNull();
    });
  });

  describe('compareVersions', () => {
    it('orders by major', () => {
      expect(compareVersions('1.0.0', '2.0.0')).toBeLessThan(0);
      expect(compareVersions('2.0.0', '1.0.0')).toBeGreaterThan(0);
    });
    it('orders by minor when major equal', () => {
      expect(compareVersions('1.2.0', '1.3.0')).toBeLessThan(0);
    });
    it('orders by patch when minor equal', () => {
      expect(compareVersions('1.0.5', '1.0.10')).toBeLessThan(0);
    });
    it('returns zero on equal', () => {
      expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
    });
    it('treats missing components as zero', () => {
      expect(compareVersions('1', '1.0.0')).toBe(0);
    });
  });

  describe('ApmCliError.render', () => {
    it('renders missing with install hint', () => {
      const out = new ApmCliError('missing').render();
      expect(out).toContain('apm CLI not found on PATH');
      expect(out).toContain('install.sh');
    });

    it('renders versionTooOld with found and required versions', () => {
      const out = new ApmCliError('versionTooOld', { foundVersion: '0.5.0' }).render();
      expect(out).toContain('0.5.0');
      expect(out).toContain(MIN_APM_VERSION);
    });

    it('renders exit with command, exit code, and stderr', () => {
      const out = new ApmCliError('exit', {
        command: 'install foo --target copilot',
        exitCode: 2,
        stderr: 'package not found\n'
      }).render();
      expect(out).toContain('install foo --target copilot');
      expect(out).toContain('exited with code 2');
      expect(out).toContain('package not found');
    });

    it('omits stderr line when stderr is empty', () => {
      const out = new ApmCliError('exit', { command: 'pack', exitCode: 1, stderr: '' }).render();
      expect(out).not.toContain('stderr:');
    });
  });
});

// -------- subprocess-mocked tests --------
//
// We mock node:child_process so version()/install()/pack() can be exercised
// without an `apm` binary installed.

vi.mock('node:child_process', () => {
  const execFileMock = vi.fn();
  const spawnMock = vi.fn();
  return {
    execFile: execFileMock,
    spawn: spawnMock,
    default: { execFile: execFileMock, spawn: spawnMock }
  };
});

// promisify(execFile) inside the adapter wraps the mocked execFile. The mock
// must call its node-style callback to satisfy promisify's contract.
async function importFresh() {
  vi.resetModules();
  return await import(
    '../../packages/squad-cli/src/cli/commands/skill/apm-cli.js'
  );
}

async function buildExecFileMock(behaviour: 'ok' | 'enoent' | 'unparseable', stdout = 'apm 0.8.12') {
  const cp = await import('node:child_process');
  // execFile signature when called from promisify: (cmd, args, opts, cb)
  (cp.execFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(
    (_cmd: string, _args: string[], _opts: unknown, cb: (err: NodeJS.ErrnoException | null, value?: { stdout: string; stderr: string }) => void) => {
      if (behaviour === 'enoent') {
        const err = new Error('not found') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        cb(err);
        return;
      }
      cb(null, { stdout: behaviour === 'unparseable' ? 'not a version' : stdout, stderr: '' });
    }
  );
}

function makeChild(): EventEmitter & { stdout: EventEmitter & { setEncoding: (e: string) => void }; stderr: EventEmitter & { setEncoding: (e: string) => void } } {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter & { setEncoding: (e: string) => void };
    stderr: EventEmitter & { setEncoding: (e: string) => void };
  };
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: (e: string) => void };
  stdout.setEncoding = vi.fn();
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: (e: string) => void };
  stderr.setEncoding = vi.fn();
  child.stdout = stdout;
  child.stderr = stderr;
  return child;
}

describe('apm-cli adapter — subprocess integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('version() returns parsed version on success', async () => {
    const adapter = await importFresh();
    await buildExecFileMock('ok', 'apm 0.9.0');
    expect(await adapter.version()).toBe('0.9.0');
  });

  it('version() throws ApmCliError(missing) on ENOENT', async () => {
    const adapter = await importFresh();
    await buildExecFileMock('enoent');
    await expect(adapter.version()).rejects.toThrow(adapter.ApmCliError);
    try {
      await adapter.version();
    } catch (e) {
      expect((e as InstanceType<typeof adapter.ApmCliError>).kind).toBe('missing');
    }
  });

  it('version() throws ApmCliError(exit) when output is unparseable', async () => {
    const adapter = await importFresh();
    await buildExecFileMock('unparseable');
    try {
      await adapter.version();
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as InstanceType<typeof adapter.ApmCliError>).kind).toBe('exit');
    }
  });

  it('ensureAvailable() throws versionTooOld when found < MIN_APM_VERSION', async () => {
    const adapter = await importFresh();
    await buildExecFileMock('ok', 'apm 0.5.0');
    try {
      await adapter.ensureAvailable();
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as InstanceType<typeof adapter.ApmCliError>).kind).toBe('versionTooOld');
    }
  });

  it('ensureAvailable() returns version when sufficient', async () => {
    const adapter = await importFresh();
    await buildExecFileMock('ok', 'apm 0.8.12');
    expect(await adapter.ensureAvailable()).toBe('0.8.12');
  });

  it('install() resolves on exit code 0 and forwards args to spawn', async () => {
    const adapter = await importFresh();
    const cp = await import('node:child_process');
    const child = makeChild();
    (cp.spawn as unknown as ReturnType<typeof vi.fn>).mockReturnValue(child);

    const promise = adapter.install('owner/repo');
    setImmediate(() => child.emit('close', 0));
    await promise;

    const callArgs = (cp.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[0]).toBe('apm');
    expect(callArgs[1]).toEqual(['install', 'owner/repo', '--target', 'copilot']);
  });

  it('install() rejects with ApmCliError(exit) on non-zero exit', async () => {
    const adapter = await importFresh();
    const cp = await import('node:child_process');
    const child = makeChild();
    (cp.spawn as unknown as ReturnType<typeof vi.fn>).mockReturnValue(child);

    const promise = adapter.install('owner/repo');
    setImmediate(() => {
      child.stderr.emit('data', 'package not found\n');
      child.emit('close', 2);
    });

    await expect(promise).rejects.toMatchObject({ kind: 'exit', details: { exitCode: 2 } });
  });

  it('install() rejects with ApmCliError(missing) when child errors with ENOENT', async () => {
    const adapter = await importFresh();
    const cp = await import('node:child_process');
    const child = makeChild();
    (cp.spawn as unknown as ReturnType<typeof vi.fn>).mockReturnValue(child);

    const promise = adapter.install('owner/repo');
    setImmediate(() => {
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      child.emit('error', err);
    });

    await expect(promise).rejects.toMatchObject({ kind: 'missing' });
  });

  it('pack() forwards format=plugin by default', async () => {
    const adapter = await importFresh();
    const cp = await import('node:child_process');
    const child = makeChild();
    (cp.spawn as unknown as ReturnType<typeof vi.fn>).mockReturnValue(child);

    const promise = adapter.pack({ cwd: '/tmp/pkg' });
    setImmediate(() => child.emit('close', 0));
    await promise;

    const callArgs = (cp.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[1]).toEqual(['pack', '--format', 'plugin']);
    expect(callArgs[2].cwd).toBe('/tmp/pkg');
  });

  it('install() honours custom target', async () => {
    const adapter = await importFresh();
    const cp = await import('node:child_process');
    const child = makeChild();
    (cp.spawn as unknown as ReturnType<typeof vi.fn>).mockReturnValue(child);

    const promise = adapter.install('owner/repo', { target: 'cursor' });
    setImmediate(() => child.emit('close', 0));
    await promise;

    const callArgs = (cp.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(callArgs[1]).toEqual(['install', 'owner/repo', '--target', 'cursor']);
  });
});
