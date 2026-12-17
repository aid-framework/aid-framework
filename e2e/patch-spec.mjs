#!/usr/bin/env node
/**
 * Add the E2E test CA path to a deployment's literal environment in a template's
 * `app.spec.yaml`. This is the one user-owned spec change a real project would make for
 * its test environment; everything else comes from the shipped template.
 *
 * Usage: node e2e/patch-spec.mjs <app.spec.yaml> <deployment-id>
 */

import { readFileSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { parse, stringify } from 'yaml';

const [specPath, deploymentId] = process.argv.slice(2);
if (specPath === undefined || deploymentId === undefined) {
  throw new Error('usage: node e2e/patch-spec.mjs <app.spec.yaml> <deployment-id>');
}
const document = parse(readFileSync(specPath, 'utf8'));
const deployment = document?.deployments?.[deploymentId];
if (deployment === null || typeof deployment !== 'object') {
  throw new Error(`template has no deployment ${deploymentId} in ${specPath}`);
}
const env = Array.isArray(deployment.env) ? deployment.env : [];
env.push({ name: 'SSL_CERT_FILE', value: '/srv/app/e2e-ca.pem' });
deployment.env = env;
writeFileSync(specPath, stringify(document));
