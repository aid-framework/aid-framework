/**
 * Child-process helpers. Commands run with `shell: false` so paths and arguments are not
 * re-parsed by a shell, and failures show only the command and its output, never the
 * environment that may hold test secret values.
 */

import { spawnSync } from 'node:child_process';
import process from 'node:process';

/** @param {string} text @param {number} max */
export function tail(text, max = 4_000) {
  return text.length <= max ? text : text.slice(text.length - max);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, input?: string, timeoutMs?: number }} [options]
 */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? process.cwd(),
    env: { ...process.env, ...options.env },
    encoding: 'utf8',
    input: options.input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs,
    shell: false,
  });
  if (result.error !== undefined) {
    throw new Error(`could not run ${command}: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    signal: result.signal,
  };
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, input?: string, timeoutMs?: number, label?: string }} [options]
 */
export function runChecked(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    const label = options.label ?? `${command} ${args.slice(0, 3).join(' ')}`;
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n');
    throw new Error(
      `${label} exited ${result.status ?? `signal ${result.signal}`}\n${tail(detail, 6_000)}`,
    );
  }
  return result;
}
