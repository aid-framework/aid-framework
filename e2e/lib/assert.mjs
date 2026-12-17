/**
 * Tiny assertion and polling helpers shared by the E2E scenarios. The scripts are plain
 * Node ESM, like `scripts/e2e-example.mjs`, so they need no test framework.
 */

import process from 'node:process';

/** @param {string} message */
export function log(message) {
  process.stdout.write(`${message}\n`);
}

/** @param {unknown} condition @param {string} message @returns {asserts condition} */
export function require(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} label
 */
export function requireEqual(actual, expected, label) {
  const left = JSON.stringify(actual);
  const right = JSON.stringify(expected);
  if (left !== right) throw new Error(`${label}: expected ${right}, got ${left}`);
}

/** @param {string} title */
export function section(title) {
  log(`\n==> ${title}`);
}

/** @param {string} message */
export function pass(message) {
  log(`    ok  ${message}`);
}

/**
 * Poll `probe` until it returns a truthy value. A thrown error is retried too, so a
 * connection refused while an ECS task is still starting is a retry rather than a fail.
 *
 * @template T
 * @param {string} description
 * @param {() => Promise<T>} probe
 * @param {{ timeoutMs?: number, intervalMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function waitFor(description, probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const started = Date.now();
  /** @type {string | undefined} */
  let lastError;
  for (;;) {
    try {
      const value = await probe();
      if (value) return value;
      lastError = `returned ${JSON.stringify(value)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `${description} timed out after ${timeoutMs}ms: ${lastError ?? 'no probe result'}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
