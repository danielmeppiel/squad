/**
 * apm CLI adapter — single chokepoint for the `apm` subprocess.
 *
 * Squad shells out to `apm` for skill installation and packaging instead of
 * reimplementing manifest parsing, lockfile management, and integrity checks.
 * This file is the only place where `apm` is invoked. All cross-platform shim
 * handling lives here; callers see a typed Promise-based API and a single
 * tagged-union error type (`ApmCliError`).
 *
 * Zero external dependencies — uses node:child_process directly.
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const APM_BIN = 'apm';

/**
 * Minimum `apm` CLI version required. `apm pack --format plugin` was first
 * shipped in 0.8.12 (see microsoft/apm CHANGELOG).
 */
export const MIN_APM_VERSION = '0.8.12';

/**
 * On Windows, `apm` is typically installed as `apm.cmd`. Node's `spawn` /
 * `execFile` cannot resolve `.cmd` shims through PATH unless `shell: true` is
 * set. We accept that compromise here at one chokepoint rather than letting it
 * spread across every call site, and we never pass user-controlled strings to
 * the shell as command names — only as positional `apm` arguments, which are
 * handled by `apm`'s own argument parser, not the OS shell.
 */
const IS_WINDOWS = process.platform === 'win32';

export type ApmCliErrorKind = 'missing' | 'exit' | 'versionTooOld';

export interface ApmCliErrorDetails {
  command?: string;
  exitCode?: number | null;
  stderr?: string;
  foundVersion?: string;
  cause?: unknown;
}

/**
 * Tagged-union error for all `apm` adapter failures. The `render()` method
 * produces a 1-3 line user-facing message that callers can pass straight to
 * `fatal()` from `cli/core/errors.js`.
 */
export class ApmCliError extends Error {
  constructor(
    public readonly kind: ApmCliErrorKind,
    public readonly details: ApmCliErrorDetails = {}
  ) {
    super(`apm CLI error: ${kind}`);
    this.name = 'ApmCliError';
  }

  render(): string {
    switch (this.kind) {
      case 'missing':
        return [
          'apm CLI not found on PATH.',
          '  Install: curl -fsSL https://raw.githubusercontent.com/microsoft/apm/main/install.sh | bash',
          '  Docs:    https://microsoft.github.io/apm/quickstart/'
        ].join('\n');
      case 'versionTooOld':
        return [
          `apm CLI version ${this.details.foundVersion ?? 'unknown'} is too old (need >= ${MIN_APM_VERSION}).`,
          '  Upgrade: curl -fsSL https://raw.githubusercontent.com/microsoft/apm/main/install.sh | bash'
        ].join('\n');
      case 'exit': {
        const lines = [`apm ${this.details.command ?? ''} exited with code ${this.details.exitCode}.`];
        if (this.details.stderr && this.details.stderr.trim()) {
          lines.push(`  stderr: ${this.details.stderr.trim()}`);
        }
        return lines.join('\n');
      }
    }
  }
}

/**
 * Parse `apm --version` output. Accepts plain "0.8.12", "apm 0.8.12",
 * or "apm version 0.8.12".
 */
export function parseVersion(raw: string): string | null {
  const m = raw.match(/(\d+\.\d+\.\d+)/);
  return m ? (m[1] ?? null) : null;
}

/**
 * Compare two semver-ish "x.y.z" strings. Returns negative if `a < b`,
 * zero if equal, positive if `a > b`. Pre-release suffixes are stripped.
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((s) => parseInt(s, 10) || 0);
  const pb = b.split('.').map((s) => parseInt(s, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

/**
 * Resolve the installed `apm` version. Throws `ApmCliError('missing')` if the
 * binary is not on PATH. Returns the parsed "x.y.z" string.
 */
export async function version(): Promise<string> {
  try {
    const { stdout } = await execFileAsync(APM_BIN, ['--version'], {
      shell: IS_WINDOWS,
      timeout: 10_000
    });
    const parsed = parseVersion(stdout);
    if (!parsed) {
      throw new ApmCliError('exit', {
        command: '--version',
        stderr: `could not parse version from output: ${stdout.trim()}`
      });
    }
    return parsed;
  } catch (err: unknown) {
    if (err instanceof ApmCliError) throw err;
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') {
      throw new ApmCliError('missing', { cause: err });
    }
    throw new ApmCliError('exit', {
      command: '--version',
      exitCode: (e as { code?: number }).code ?? null,
      stderr: e.message,
      cause: err
    });
  }
}

/**
 * Verify `apm` is on PATH and meets the minimum version. Throws
 * `ApmCliError('missing'|'versionTooOld')` otherwise. Returns the resolved
 * version string on success.
 */
export async function ensureAvailable(): Promise<string> {
  const found = await version();
  if (compareVersions(found, MIN_APM_VERSION) < 0) {
    throw new ApmCliError('versionTooOld', { foundVersion: found });
  }
  return found;
}

interface RunStreamingOptions {
  cwd?: string;
  /** Prefix to prepend to each forwarded stdout/stderr line. Default: "[apm] ". */
  prefix?: string;
}

/**
 * Spawn `apm` with the given args and stream stdout/stderr to the parent
 * process's streams, line-buffered, with a prefix. Resolves on exit code 0,
 * throws `ApmCliError('exit')` otherwise.
 */
async function runStreaming(args: string[], opts: RunStreamingOptions = {}): Promise<void> {
  const prefix = opts.prefix ?? '[apm] ';
  return new Promise<void>((resolve, reject) => {
    let child;
    try {
      child = spawn(APM_BIN, args, {
        cwd: opts.cwd,
        shell: IS_WINDOWS,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'ENOENT') {
        reject(new ApmCliError('missing', { cause: err }));
      } else {
        reject(new ApmCliError('exit', { command: args.join(' '), stderr: e.message, cause: err }));
      }
      return;
    }

    let stderrBuf = '';
    const forward = (
      stream: NodeJS.ReadableStream,
      sink: NodeJS.WritableStream,
      capture?: (chunk: string) => void
    ) => {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        if (capture) capture(chunk);
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          sink.write(`${prefix}${line}\n`);
        }
      });
      stream.on('end', () => {
        if (pending) sink.write(`${prefix}${pending}\n`);
      });
    };

    forward(child.stdout!, process.stdout);
    forward(child.stderr!, process.stderr, (chunk) => {
      stderrBuf += chunk;
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new ApmCliError('missing', { cause: err }));
      } else {
        reject(new ApmCliError('exit', { command: args.join(' '), stderr: err.message, cause: err }));
      }
    });

    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new ApmCliError('exit', {
          command: args.join(' '),
          exitCode: code,
          stderr: stderrBuf
        }));
      }
    });
  });
}

export interface InstallOptions {
  cwd?: string;
  /** APM install --target value. Defaults to 'copilot' since Squad targets Copilot CLI. */
  target?: string;
}

/**
 * Run `apm install <source> --target <target>` in `cwd`. Streams output with
 * `[apm]` prefix. Throws `ApmCliError` on failure.
 */
export async function install(source: string, opts: InstallOptions = {}): Promise<void> {
  const target = opts.target ?? 'copilot';
  await runStreaming(['install', source, '--target', target], { cwd: opts.cwd });
}

export interface PackOptions {
  cwd?: string;
  /** APM pack --format value. Defaults to 'plugin'. */
  format?: string;
}

/**
 * Run `apm pack --format <format>` in `cwd`. Streams output with `[apm]`
 * prefix. Throws `ApmCliError` on failure.
 */
export async function pack(opts: PackOptions = {}): Promise<void> {
  const format = opts.format ?? 'plugin';
  await runStreaming(['pack', '--format', format], { cwd: opts.cwd });
}
