/**
 * Docker helpers used by the assertion suite: inspect the built application image and
 * query the official Postgres container.
 */

import { runChecked } from './process.mjs';

/** @param {string} tag @returns {any} */
export function imageConfig(tag) {
  const result = runChecked('docker', ['image', 'inspect', tag], { label: 'docker image inspect' });
  const parsed = JSON.parse(result.stdout);
  return parsed[0];
}

/** @param {string} container @param {string} sql */
export function psql(container, sql) {
  const result = runChecked(
    'docker',
    [
      'exec',
      container,
      'psql',
      '-U',
      'aid',
      '-d',
      'aid',
      '-t',
      '-A',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { label: 'psql query' },
  );
  return result.stdout.trim();
}
