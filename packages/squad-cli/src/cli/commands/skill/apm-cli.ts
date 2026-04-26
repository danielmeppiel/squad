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
 * set. When `shell: true` is in effect, every argument is interpreted by
 * `cmd.exe`, so user-supplied strings (install sources, pack formats, etc.)
 * could be reinterpreted as shell metacharacters. We therefore validate every
 * untrusted argument with `assertSafeArg()` before passing it to `spawn`.
 */
const IS_WINDOWS = process.platform === 'win32';

/**
 * Characters that are unsafe in `cmd.exe` argument context: shell separators,
 * pipes, redirection, environment expansion, command grouping, and quotes.
 * Path separators (`/`, `\`), `.`, `-`, `_`, `:`, `@`, `+`, `~`, `=`, `#`,
 * digits, and letters are allowed — that covers GitHub `owner/repo`,
 * `owner/repo/sub-path`, `https://...` URLs, semantic versions, and absolute
 * Windows paths like `C:\foo`.
 */
const UNSAFE_ARG_RE = /[&|<>^%`"'$;()\[\]{}!\s]/;

function assertSafeArg(value: string, role: string): void {
  if (UNSAFE_ARG_RE.test(value)) {
    throw new ApmCliError('exit', {
      command: role,
      stderr: `argument contains unsafe characters: ${JSON.stringify(value)}`
    });
  }
}

export type ApmCliErrorKind = 'missing' | 'exit' | 'versionTooOld' | 'timeout';

export interface ApmCliErrorDetails {
  command?: string;
  exitCode?: number | null;
  stderr?: string;
  foundVersion?: string;
  timeoutMs?: number;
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
      case 'timeout':
        return [
          `apm ${this.details.command ?? ''} timed out after ${this.details.timeoutMs ?? 0}ms.`,
          '  Re-run with SQUAD_APM_TIMEOUT_MS=<larger value> if the operation is legitimately long.'
        ].join('\n');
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

let cachedVersion: string | undefined;

/**
 * Cached variant of `ensureAvailable()` for repeated calls within one process.
 * `install()` and `pack()` use this to guarantee the version gate runs at
 * least once per process, regardless of whether the caller remembered to.
 *
 * Exposed for tests via `_resetVersionCache()`.
 */
async function ensureAvailableCached(): Promise<string> {
  if (cachedVersion === undefined) {
    cachedVersion = await ensureAvailable();
  }
  return cachedVersion;
}

/** Test hook — clears the in-process version cache. Not part of the stable API. */
export function _resetVersionCache(): void {
  cachedVersion = undefined;
}

/** Default subprocess timeout for install/pack, in milliseconds. */
export const DEFAULT_APM_TIMEOUT_MS = 600_000;

function resolveTimeoutMs(opts: { timeoutMs?: number }): number {
  if (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0) return opts.timeoutMs;
  const env = process.env.SQUAD_APM_TIMEOUT_MS;
  if (env) {
    const parsed = parseInt(env, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_APM_TIMEOUT_MS;
}

interface RunStreamingOptions {
  cwd?: string;
  /** Prefix to prepend to each forwarded stdout/stderr line. Default: "[apm] ". */
  prefix?: string;
  /** Hard timeout in milliseconds. Defaults via `resolveTimeoutMs()`. */
  timeoutMs?: number;
}

/**
 * Spawn `apm` with the given args and stream stdout/stderr to the parent
 * process's streams, line-buffered, with a prefix. Resolves on exit code 0,
 * throws `ApmCliError('exit'|'timeout')` otherwise.
 */
async function runStreaming(args: string[], opts: RunStreamingOptions = {}): Promise<void> {
  const prefix = opts.prefix ?? '[apm] ';
  const timeoutMs = resolveTimeoutMs(opts);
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
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);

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
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new ApmCliError('missing', { cause: err }));
      } else {
        reject(new ApmCliError('exit', { command: args.join(' '), stderr: err.message, cause: err }));
      }
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new ApmCliError('timeout', {
          command: args.join(' '),
          timeoutMs,
          stderr: stderrBuf
        }));
        return;
      }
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
  /** Hard timeout in milliseconds. */
  timeoutMs?: number;
}

/**
 * Run `apm install <source> --target <target>` in `cwd`. Streams output with
 * `[apm]` prefix. Throws `ApmCliError` on failure.
 *
 * Calls `ensureAvailableCached()` first so callers cannot accidentally bypass
 * the version gate.
 */
export async function install(source: string, opts: InstallOptions = {}): Promise<void> {
  const target = opts.target ?? 'copilot';
  assertSafeArg(source, 'install <source>');
  assertSafeArg(target, 'install --target');
  await ensureAvailableCached();
  await runStreaming(['install', source, '--target', target], {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs
  });
}

export interface PackOptions {
  cwd?: string;
  /** APM pack --format value. Defaults to 'plugin'. */
  format?: string;
  /** Hard timeout in milliseconds. */
  timeoutMs?: number;
}

/**
 * Run `apm pack --format <format>` in `cwd`. Streams output with `[apm]`
 * prefix. Throws `ApmCliError` on failure.
 *
 * Calls `ensureAvailableCached()` first so callers cannot accidentally bypass
 * the version gate.
 */
export async function pack(opts: PackOptions = {}): Promise<void> {
  const format = opts.format ?? 'plugin';
  assertSafeArg(format, 'pack --format');
  await ensureAvailableCached();
  await runStreaming(['pack', '--format', format], {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs
  });
}
