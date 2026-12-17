#!/usr/bin/env node
/**
 * Create the throwaway OIDC signing keys (persisted 0600) and the JWKS document the
 * mock sidecar serves. The same keys are reloaded by `verify.mjs` to mint test tokens.
 *
 * Usage: node e2e/make-oidc-keys.mjs <key-dir> <jwks-path>
 */

import { writeFileSync } from 'node:fs';
import process from 'node:process';
import { createJwtFixture } from './lib/jwt.mjs';

const [keyDir, jwksPath] = process.argv.slice(2);
if (keyDir === undefined || jwksPath === undefined) {
  throw new Error('usage: node e2e/make-oidc-keys.mjs <key-dir> <jwks-path>');
}
const jwt = createJwtFixture({
  issuer: 'https://login.example.com',
  audience: 'aid-base',
  keyDir,
});
writeFileSync(jwksPath, JSON.stringify(jwt.jwks));
