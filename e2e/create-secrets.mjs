#!/usr/bin/env node
/**
 * Create one scenario test secret in Floci's Secrets Manager from a value streamed on
 * stdin, and merge its name -> ARN entry into the run's JSON map. The workflow redirects
 * the 0600 secret file into stdin, so the value never enters argv, a log line, or a path
 * this script opens itself.
 *
 * Usage: API_PORT=<port> node e2e/create-secrets.mjs <scenario> <arns-json> <name> < secret-file
 */

import { readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { require } from './lib/assert.mjs';
import { createFlociClient } from './lib/floci.mjs';

/** @param {string} path @returns {Promise<Record<string, string>>} */
async function readArns(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    require(typeof parsed === 'object' && parsed !== null, `${path} is not a JSON object`);
    return parsed;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    return {};
  }
}

const [scenario, arnsPath, name] = process.argv.slice(2);
if (scenario === undefined || arnsPath === undefined || name === undefined) {
  throw new Error(
    'usage: API_PORT=<port> node e2e/create-secrets.mjs <scenario> <arns-json> <name> < secret-file',
  );
}
const apiPort = Number(process.env.API_PORT);
require(Number.isFinite(apiPort) && apiPort > 0, 'API_PORT must be set to the Floci API port');

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const value = Buffer.concat(chunks).toString('utf8');
require(value !== '', `no secret value was streamed on stdin for ${name}`);

const created = await createFlociClient(apiPort).createSecret(`aid-e2e/${scenario}/${name}`, value);
const arn = created.ARN ?? created.arn;
require(typeof arn === 'string' &&
  arn.startsWith(
    'arn:aws:secretsmanager:',
  ), `unexpected secret ARN for ${name}: ${JSON.stringify(created)}`);

const arns = await readArns(arnsPath);
arns[name] = arn;
await writeFile(arnsPath, JSON.stringify(arns));
