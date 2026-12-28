import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface EvalClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const systemEvalClock: EvalClock = {
  now: () => Date.now(),
  sleep: (ms: number) =>
    new Promise((resolve) => {
      if (ms <= 0) {
        resolve();
        return;
      }
      setTimeout(resolve, ms);
    }),
};

/**
 * Redacts all secret strings (length >= 8, non-placeholder) using deterministic
 * length-descending literal String.prototype.replaceAll (never unescaped RegExp).
 */
export function redactSecrets(input: string, secrets: readonly string[]): string {
  if (!input || secrets.length === 0) {
    return input;
  }
  const uniqueSorted = Array.from(
    new Set(
      secrets.filter(
        (s) =>
          typeof s === 'string' &&
          s.length >= 8 &&
          !s.includes('REPLACE_ME'),
      ),
    ),
  ).sort((a, b) => b.length - a.length);

  let out = input;
  for (const secret of uniqueSorted) {
    out = out.replaceAll(secret, '[REDACTED_SECRET]');
  }
  return out;
}

export function redactJsonObject<T>(value: T, secrets: readonly string[]): T {
  if (secrets.length === 0) return value;
  const serialized = JSON.stringify(value);
  return JSON.parse(redactSecrets(serialized, secrets)) as T;
}

export async function execFileCapture(
  command: string,
  args: string[],
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  },
): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  try {
    const res = await execFileAsync(command, args, {
      cwd: options?.cwd,
      env: options?.env,
      timeout: options?.timeoutMs ?? 15_000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    return {
      ok: true,
      stdout: String(res.stdout ?? ''),
      stderr: String(res.stderr ?? ''),
      exitCode: 0,
    };
  } catch (err) {
    const e = err as {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: number | string;
    };
    return {
      ok: false,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => resolve());
      killer.on('close', () => resolve());
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

export interface SpawnWithTimeoutParams {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdinText?: string;
  timeoutMs: number;
  killGraceMs?: number;
  rawLogStream?: fs.WriteStream;
  secrets?: readonly string[];
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  killTreeFn?: (pid: number) => Promise<void>;
}

export interface SpawnWithTimeoutResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  spawnError?: string;
}

export async function spawnWithTimeout(
  params: SpawnWithTimeoutParams,
): Promise<SpawnWithTimeoutResult> {
  const {
    command,
    args,
    cwd,
    env,
    stdinText,
    timeoutMs,
    killGraceMs = 3_000,
    rawLogStream,
    secrets = [],
    onStdoutLine,
    onStderrLine,
    killTreeFn = killProcessTree,
  } = params;

  const startedAt = Date.now();

  return await new Promise<SpawnWithTimeoutResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;
    let settled = false;
    let spawnError: string | undefined;
    let graceTimer: NodeJS.Timeout | undefined;
    let forceKillPromise: Promise<void> | undefined;

    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let rawStdoutLineBuf = '';
    let rawStderrLineBuf = '';

    const writeRedactedLine = (lineWithNewline: string): void => {
      if (!rawLogStream || !lineWithNewline) return;
      try {
        rawLogStream.write(redactSecrets(lineWithNewline, secrets));
      } catch {
        // ignore log write errors during teardown
      }
    };

    const bufferRawLines = (buf: string): string => {
      let remainder = buf;
      let idx = remainder.indexOf('\n');
      while (idx !== -1) {
        writeRedactedLine(remainder.slice(0, idx + 1));
        remainder = remainder.slice(idx + 1);
        idx = remainder.indexOf('\n');
      }
      return remainder;
    };

    const flushLineBuf = (
      buf: string,
      cb?: (line: string) => void,
    ): string => {
      if (!cb) return '';
      let remainder = buf;
      let idx = remainder.indexOf('\n');
      while (idx !== -1) {
        const line = remainder.slice(0, idx).replace(/\r$/, '');
        cb(line);
        remainder = remainder.slice(idx + 1);
        idx = remainder.indexOf('\n');
      }
      return remainder;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = stdoutDecoder.write(chunk);
      stdout += text;
      rawStdoutLineBuf = bufferRawLines(rawStdoutLineBuf + text);
      if (onStdoutLine) {
        stdoutBuf = flushLineBuf(stdoutBuf + text, onStdoutLine);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = stderrDecoder.write(chunk);
      stderr += text;
      rawStderrLineBuf = bufferRawLines(rawStderrLineBuf + text);
      if (onStderrLine) {
        stderrBuf = flushLineBuf(stderrBuf + text, onStderrLine);
      }
    });

    child.stdin?.on('error', () => {
      // ignore EPIPE if child closed stdin early
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.end(stdinText, 'utf8');
    } else if (child.stdin) {
      child.stdin.end();
    }

    const hardTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.stdin?.destroy();
      } catch {
        // ignore
      }
      if (process.platform === 'win32') {
        // On Windows, child.kill('SIGTERM') calls TerminateProcess on the direct
        // child only, orphaning grandchild MCP processes before taskkill /T runs.
        // Give stdin-close a short grace window, then terminate the entire tree.
        graceTimer = setTimeout(() => {
          if (child.pid) {
            forceKillPromise = killTreeFn(child.pid);
          }
        }, Math.min(killGraceMs, 500));
      } else {
        try {
          if (child.pid) {
            process.kill(-child.pid, 'SIGTERM');
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
        graceTimer = setTimeout(() => {
          if (child.pid) {
            forceKillPromise = killTreeFn(child.pid);
          }
        }, killGraceMs);
      }
    }, timeoutMs);

    const finalize = async (code: number | null): Promise<void> => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (forceKillPromise) {
        await forceKillPromise.catch(() => undefined);
      }
      const stdoutTail = stdoutDecoder.end();
      if (stdoutTail) {
        stdout += stdoutTail;
        rawStdoutLineBuf += stdoutTail;
        stdoutBuf += stdoutTail;
      }
      const stderrTail = stderrDecoder.end();
      if (stderrTail) {
        stderr += stderrTail;
        rawStderrLineBuf += stderrTail;
        stderrBuf += stderrTail;
      }
      if (rawStdoutLineBuf.length > 0) {
        writeRedactedLine(rawStdoutLineBuf);
        rawStdoutLineBuf = '';
      }
      if (rawStderrLineBuf.length > 0) {
        writeRedactedLine(rawStderrLineBuf);
        rawStderrLineBuf = '';
      }
      if (onStdoutLine && stdoutBuf.length > 0) {
        onStdoutLine(stdoutBuf.replace(/\r$/, ''));
      }
      if (onStderrLine && stderrBuf.length > 0) {
        onStderrLine(stderrBuf.replace(/\r$/, ''));
      }
      resolve({
        exitCode: timedOut ? 124 : (code ?? (spawnError ? 1 : 0)),
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
        spawnError,
      });
    };

    child.on('error', (err) => {
      spawnError = err.message;
      void finalize(1);
    });

    child.on('close', (code) => {
      void finalize(code);
    });
  });
}

export interface ProcessInspection {
  alive: boolean;
  commandLine: string | null;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

/**
 * Inspects whether a PID is alive and reads its command line without using `wmic`
 * (removed on Windows 11). Uses PowerShell CIM on Windows, /proc on Linux, ps on macOS.
 */
export async function inspectProcess(pid: number): Promise<ProcessInspection> {
  if (!isPidAlive(pid)) {
    return { alive: false, commandLine: null };
  }

  if (process.platform === 'win32') {
    const psScript = `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`;
    let res = await execFileCapture(
      'pwsh',
      ['-NoProfile', '-Command', psScript],
      { timeoutMs: 8_000 },
    );
    if (!res.ok) {
      res = await execFileCapture(
        'powershell',
        ['-NoProfile', '-Command', psScript],
        { timeoutMs: 8_000 },
      );
    }
    const cmd = res.ok ? res.stdout.trim() : '';
    return { alive: true, commandLine: cmd.length > 0 ? cmd : null };
  }

  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const cmd = raw.replace(/\0+/g, ' ').trim();
      return { alive: true, commandLine: cmd.length > 0 ? cmd : null };
    } catch {
      return { alive: true, commandLine: null };
    }
  }

  const res = await execFileCapture('ps', ['-p', String(pid), '-o', 'command='], {
    timeoutMs: 5_000,
  });
  const cmd = res.ok ? res.stdout.trim() : '';
  return { alive: true, commandLine: cmd.length > 0 ? cmd : null };
}

export interface RunnerLockPayload {
  pid: number;
  startedAt: string;
  commandHint: string;
}

export interface RunnerLockHandle {
  lockPath: string;
  payload: RunnerLockPayload;
  release(): void;
}

export async function acquireRunnerLock(params: {
  dataDir: string;
  forceUnlock?: boolean;
  clock?: EvalClock;
  inspectProcessFn?: (pid: number) => Promise<ProcessInspection>;
}): Promise<RunnerLockHandle> {
  const {
    dataDir,
    forceUnlock = false,
    clock = systemEvalClock,
    inspectProcessFn = inspectProcess,
  } = params;

  fs.mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'eval-runner.lock');
  const payload: RunnerLockPayload = {
    pid: process.pid,
    startedAt: new Date(clock.now()).toISOString(),
    commandHint: 'imaginary-codex-eval',
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify(payload, null, 2), undefined, 'utf8');
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        payload,
        release() {
          if (released) return;
          released = true;
          try {
            if (fs.existsSync(lockPath)) {
              const current = JSON.parse(
                fs.readFileSync(lockPath, 'utf8'),
              ) as Partial<RunnerLockPayload>;
              if (current.pid === process.pid) {
                fs.unlinkSync(lockPath);
              }
            }
          } catch {
            // ignore cleanup errors
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }

      const tryRemoveLock = (): void => {
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {
          // Windows EBUSY/EPERM when another process still holds the handle
        }
      };

      if (forceUnlock) {
        tryRemoveLock();
        continue;
      }

      let existing: Partial<RunnerLockPayload> | null = null;
      try {
        existing = JSON.parse(
          fs.readFileSync(lockPath, 'utf8'),
        ) as Partial<RunnerLockPayload>;
      } catch {
        // Guard against TOCTOU race where lock creator opened the file but hasn't finished writing
        let lockAgeMs = Infinity;
        try {
          lockAgeMs = Date.now() - fs.statSync(lockPath).mtimeMs;
        } catch {
          // already removed
        }
        if (lockAgeMs < 2_000) {
          await clock.sleep(100);
          continue;
        }
        tryRemoveLock();
        continue;
      }

      const oldPid = existing?.pid;
      if (typeof oldPid !== 'number' || !Number.isInteger(oldPid) || oldPid <= 0) {
        tryRemoveLock();
        continue;
      }

      const info = await inspectProcessFn(oldPid);
      if (!info.alive) {
        tryRemoveLock();
        continue;
      }

      const cmdLower = (info.commandLine ?? '').toLowerCase();
      const looksLikeEval =
        cmdLower.includes('eval') ||
        cmdLower.includes('tsx') ||
        cmdLower.includes('vitest');
      if (info.commandLine !== null && !looksLikeEval) {
        // PID reused by an unrelated process -> reclaim stale lock
        tryRemoveLock();
        continue;
      }

      throw new Error(
        `Another eval runner lock is active at ${lockPath} (pid=${oldPid}, startedAt=${existing.startedAt ?? 'unknown'}). Wait for it to finish or pass --force-unlock.`,
      );
    }
  }

  throw new Error(`Failed to acquire runner lock at ${lockPath} after retries.`);
}
