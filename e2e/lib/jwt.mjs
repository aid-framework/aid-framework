/**
 * RSA keys, a JWKS document and JWT minting for the mock OIDC provider.
 *
 * Keys are generated per run in the temp directory and never committed. When `keyDir` is
 * given, the private keys are persisted there (0600) so separate E2E steps — the process
 * that starts the mock sidecar and the process that mints test tokens — use the same
 * signing material; without it both keys live only in memory. The public half becomes
 * the mock's JWKS and a second throwaway key signs the forged tokens.
 */

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signBytes,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** @param {Buffer | string} value */
function base64url(value) {
  return Buffer.from(value)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

/** @param {unknown} value */
function encodeJson(value) {
  return base64url(JSON.stringify(value));
}

/**
 * @param {string | undefined} keyDir
 * @returns {{ privateKey: import('node:crypto').KeyObject, wrongPrivateKey: import('node:crypto').KeyObject }}
 */
function loadOrCreateKeys(keyDir) {
  if (keyDir === undefined) {
    return {
      privateKey: generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey,
      wrongPrivateKey: generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey,
    };
  }
  mkdirSync(keyDir, { recursive: true });
  const signingPath = join(keyDir, 'oidc-signing.pem');
  const wrongPath = join(keyDir, 'oidc-wrong.pem');
  return {
    privateKey: createPrivateKey(loadOrCreatePem(signingPath)),
    wrongPrivateKey: createPrivateKey(loadOrCreatePem(wrongPath)),
  };
}

/**
 * Read a persisted PKCS#8 key, or create it atomically with owner-only permissions. The
 * exclusive create avoids an `existsSync` check-then-use race when separate processes
 * share the key directory.
 *
 * @param {string} path
 * @returns {string}
 */
function loadOrCreatePem(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  const pem = generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey.export({
    type: 'pkcs8',
    format: 'pem',
  });
  try {
    writeFileSync(path, pem, { mode: 0o600, flag: 'wx' });
    return pem;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') {
      return readFileSync(path, 'utf8');
    }
    throw error;
  }
}

/**
 * @param {{
 *   issuer?: string,
 *   audience?: string,
 *   kid?: string,
 *   clockSkewSeconds?: number,
 *   keyDir?: string,
 * }} [options]
 */
export function createJwtFixture(options = {}) {
  const issuer = options.issuer ?? 'https://login.example.com';
  const audience = options.audience ?? 'aid-base';
  const kid = options.kid ?? 'aid-e2e-key-1';
  const clockSkewSeconds = options.clockSkewSeconds ?? 0;

  const { privateKey, wrongPrivateKey } = loadOrCreateKeys(options.keyDir);
  const publicKey = createPublicKey(privateKey);
  const jwk = publicKey.export({ format: 'jwk' });
  const jwks = {
    keys: [{ ...jwk, kid, use: 'sig', alg: 'RS256' }],
  };

  /**
   * @param {Record<string, unknown>} payload
   * @param {{ privateKey?: import('node:crypto').KeyObject, kid?: string }} [signOptions]
   */
  function sign(payload, signOptions = {}) {
    const header = {
      alg: 'RS256',
      typ: 'JWT',
      kid: signOptions.kid ?? kid,
    };
    const encodedHeader = encodeJson(header);
    const encodedPayload = encodeJson(payload);
    const signingInput = `${encodedHeader}.${encodedPayload}`;
    const signature = signBytes(
      'RSA-SHA256',
      Buffer.from(signingInput),
      signOptions.privateKey ?? privateKey,
    );
    return `${signingInput}.${base64url(signature)}`;
  }

  /**
   * @param {Record<string, unknown>} [overrides]
   * @param {{ privateKey?: import('node:crypto').KeyObject, kid?: string }} [signOptions]
   */
  function token(overrides = {}, signOptions = {}) {
    const now = Math.floor(Date.now() / 1000);
    return sign(
      {
        iss: issuer,
        aud: audience,
        sub: 'e2e-writer',
        roles: [],
        scp: ['app:write'],
        iat: now - clockSkewSeconds,
        exp: now + 300,
        ...overrides,
      },
      signOptions,
    );
  }

  /** @param {Record<string, unknown>} [overrides] */
  function wrongKeyToken(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    return sign(
      {
        iss: issuer,
        aud: audience,
        sub: 'e2e-writer',
        roles: [],
        scp: ['app:write'],
        iat: now,
        exp: now + 300,
        ...overrides,
      },
      { privateKey: wrongPrivateKey },
    );
  }

  /** @param {Record<string, unknown>} [overrides] */
  function unsignedToken(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer,
      aud: audience,
      sub: 'e2e-writer',
      roles: [],
      scp: ['app:write'],
      iat: now,
      exp: now + 300,
      ...overrides,
    };
    return `${encodeJson({ alg: 'none', typ: 'JWT' })}.${encodeJson(payload)}.`;
  }

  return {
    issuer,
    audience,
    kid,
    jwks,
    privateKey,
    publicKey,
    sign,
    token,
    wrongKeyToken,
    unsignedToken,
  };
}
