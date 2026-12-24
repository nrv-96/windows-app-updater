/**
 * Generic helper for running the package manager CLIs.
 *
 * Security notes:
 *  - Commands are always executed with `spawn` and an argument array. No shell
 *    is involved, so package identifiers can never be interpreted as shell
 *    syntax.
 *  - Every argument that originates from package metadata is validated
 *    against a strict allow-list pattern before it is handed to the CLI.
 *  - Each call has a hard timeout and the whole process tree is terminated
 *    when it expires, because the package managers spawn installers that can
 *    outlive them.
 */

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';

export interface CliRunOptions {
  /** The executable to run. */
  executable: string;
  /** Arguments. Never interpreted by a shell. */
  args: string[];
  /** Hard limit for the whole operation. */
  timeoutMs?: number;
  /** Called for every line the CLI writes to stdout or stderr. */
  onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
  /** Cancels the operation (and kills the process tree). */
  signal?: AbortSignal;
  /** Working directory for the child process. */
  cwd?: string;
}

export interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** True when the operation was stopped because it exceeded its timeout. */
  timedOut: boolean;
  /** True when the operation was stopped because it was cancelled. */
  cancelled: boolean;
  durationMs: number;
}

/**
 * Kill a process and every child it spawned (the package managers start
 * installers, which can survive their parent).
 */
export function killProcessTree(pid: number): void {
  if (!pid || pid <= 0) return;
  try {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    }).on('error', () => {
      // Nothing else we can do; the child is detached from our kill anyway.
    });
  } catch {
    // Ignore failures; the timeout still resolves the promise.
  }
}

/**
 * Pick the first candidate that exists and looks like a real executable.
 *
 * A zero length file is rejected on purpose: broken app execution aliases in
 * `System32` would otherwise shadow the real program.
 */
export function resolveExecutable(candidates: string[], fallback: string): string {
  for (const candidate of candidates) {
    try {
      if (!existsSync(candidate)) continue;
      const stats = statSync(candidate);
      if (!stats.isFile() || stats.size === 0) continue;
      return candidate;
    } catch {
      // Ignore unreadable candidates.
    }
  }
  return fallback;
}

/**
 * Run a command line tool and collect its output.
 */
export async function runCli(options: CliRunOptions): Promise<CliRunResult> {
  const { executable, args, timeoutMs = 120_000, onLine, signal, cwd } = options;
  const startedAt = Date.now();

  if (signal?.aborted) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      cancelled: true,
      durationMs: 0,
    };
  }

  return new Promise<CliRunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const child = spawn(executable, args, {
      shell: false,
      windowsHide: true,
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const emitLines = (chunk: string, stream: 'stdout' | 'stderr') => {
      if (!onLine) return;
      for (const line of chunk.split(/\r\n|\r|\n/)) {
        const trimmed = line.trim();
        if (trimmed) onLine(trimmed, stream);
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
      emitLines(chunk, 'stdout');
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
      emitLines(chunk, 'stderr');
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid ?? 0);
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      killProcessTree(child.pid ?? 0);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        cancelled,
        durationMs: Date.now() - startedAt,
      });
    };

    child.on('error', (error) => {
      stderr += `\n${error.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

/**
 * True when the output indicates that the tool is not installed.
 */
export function isMissingExecutable(result: CliRunResult): boolean {
  const combined = `${result.stdout}\n${result.stderr}`;
  return /not recognized as an internal or external command|ENOENT|cannot find the file/i.test(
    combined,
  );
}

/**
 * Find every executable with the given name on `PATH`.
 */
export async function findOnPath(name: string): Promise<string[]> {
  try {
    const result = await runCli({
      executable: 'where.exe',
      args: [name],
      timeoutMs: 15_000,
    });
    if (result.exitCode !== 0) return [];
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
