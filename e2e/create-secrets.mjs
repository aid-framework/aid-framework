#!/usr/bin/env node
/**
 * Create the scenario's test secrets in Floci's Secrets Manager and write their
 * name -> ARN map to a JSON file. Secret values are read from the run workspace and
 * never printed or put in argv.
 *
 * Usage: API_PORT=<port> node e2e/create-secrets.mjs <workdir> <scenario> <arns-json> <name>...
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { require } from './lib/assert.mjs';
import { createFlociClient } from './lib/floci.mjs';

const [workDir, scenario, arnsPath, ...names] = process.argv.slice(2);
if (
  workDir === undefined ||
  scenario === undefined ||
  arnsPath === undefined ||
  names.length === 0
) {
  throw new Error(
    'usage: API_PORT=<port> node e2e/create-secrets.mjs <workdir> <scenario> <arns-json> <name>...',
  );
}
const apiPort = Number(process.env.API_PORT);
require(Number.isFinite(apiPort) && apiPort > 0, 'API_PORT must be set to the Floci API port');
const floci = createFlociClient(apiPort);
/** @type {Record<string, string>} */
const arns = {};
for (const name of names) {
  const value = readFileSync(join(workDir, 'secrets', name), 'utf8');
  const created = await floci.createSecret(`aid-e2e/${scenario}/${name}`, value);
  const arn = created.ARN ?? created.arn;
  require(typeof arn === 'string' &&
    arn.startsWith(
      'arn:aws:secretsmanager:',
    ), `unexpected secret ARN for ${name}: ${JSON.stringify(created)}`);
  arns[name] = arn;
}
writeFileSync(arnsPath, JSON.stringify(arns));
