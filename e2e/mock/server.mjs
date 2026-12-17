/**
 * Deterministic HTTPS sidecar that speaks both dialects the generated apps call:
 *
 *   - OpenAI-compatible POST /v1/chat/completions, refusing any bearer token other than
 *     MOCK_API_KEY so secret injection is proven rather than assumed;
 *   - OIDC discovery and JWKS at /login.example.com paths, with the public key half of
 *     the RSA pair the harness signs JWTs with.
 *
 * It also exposes /_e2e/stats on the host-published port. That port is bound to
 * 127.0.0.1 only; the Docker-network aliases api.openai.com and login.example.com are
 * what the task containers use.
 */

import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import process from 'node:process';

const PORT = 443;
const API_KEY = process.env.MOCK_API_KEY ?? '';
const ISSUER = process.env.MOCK_OIDC_ISSUER ?? 'https://login.example.com';
const AUDIENCE = process.env.MOCK_AUDIENCE ?? 'aid-base';

const tlsCert = readFileSync(new URL('./tls.crt', import.meta.url));
const tlsKey = readFileSync(new URL('./tls.key', import.meta.url));
const jwks = JSON.parse(readFileSync(new URL('./jwks.json', import.meta.url), 'utf8'));

const ANSWER = 'E2E model answer from mock provider';
const AGENT_ANSWER = 'E2E agent answer';
const PII_ANSWER = 'Contact ada.lovelace@example.org for the account details.';

const stats = {
  requests: 0,
  authFailures: 0,
  completions: 0,
  toolCalls: 0,
  toolResultRequests: 0,
  pipelineCalls: 0,
  agentCalls: 0,
  models: [],
};

function resetStats() {
  stats.requests = 0;
  stats.authFailures = 0;
  stats.completions = 0;
  stats.toolCalls = 0;
  stats.toolResultRequests = 0;
  stats.pipelineCalls = 0;
  stats.agentCalls = 0;
  stats.models = [];
}

/** @param {import('node:http').ServerResponse} response @param {number} status @param {unknown} body */
function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

/** @param {import('node:http').IncomingMessage} request */
async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** @param {unknown} message */
function isToolResult(message) {
  return (
    message !== null &&
    typeof message === 'object' &&
    /** @type {{ role?: unknown }} */ (message).role === 'tool'
  );
}

/** @param {unknown} message */
function messageText(message) {
  if (message === null || typeof message !== 'object') return '';
  const content = /** @type {{ content?: unknown }} */ (message).content;
  return typeof content === 'string' ? content : '';
}

/** @param {Array<unknown>} messages */
function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message !== null &&
      typeof message === 'object' &&
      /** @type {{ role?: unknown }} */ (message).role === 'user'
    ) {
      return messageText(message);
    }
  }
  return '';
}

/** @param {Array<unknown>} messages @param {string} prefix */
function containsMarker(messages, prefix) {
  return messages.some((message) => messageText(message).includes(prefix));
}

function completionBody(message, finishReason = 'stop') {
  return {
    id: 'chatcmpl-e2e',
    object: 'chat.completion',
    created: 0,
    model: 'gpt-4o-mini',
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason,
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
  };
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 */
/** @param {string} presented @param {string} expected */
function bearerMatches(presented, expected) {
  if (expected === '') return false;
  const left = Buffer.from(presented, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

async function handleCompletions(request, response) {
  const expected = API_KEY === '' ? '' : `Bearer ${API_KEY}`;
  const authorization = request.headers.authorization ?? '';
  if (!bearerMatches(authorization, expected)) {
    stats.authFailures += 1;
    sendJson(response, 401, {
      error: { message: 'Incorrect API key provided', type: 'invalid_request_error' },
    });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readBody(request));
  } catch {
    sendJson(response, 400, { error: { message: 'request body is not JSON' } });
    return;
  }
  if (body === null || typeof body !== 'object' || !Array.isArray(body.messages)) {
    sendJson(response, 400, { error: { message: 'messages is required' } });
    return;
  }

  stats.requests += 1;
  if (typeof body.model === 'string' && !stats.models.includes(body.model)) {
    stats.models.push(body.model);
  }

  const messages = body.messages;
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  if (hasTools) {
    stats.agentCalls += 1;
    if (messages.some(isToolResult)) {
      stats.toolResultRequests += 1;
      stats.completions += 1;
      sendJson(response, 200, completionBody({ role: 'assistant', content: AGENT_ANSWER }));
      return;
    }

    const summary = lastUserText(messages).slice(0, 180) || 'Apply the requested change';
    stats.toolCalls += 1;
    sendJson(
      response,
      200,
      completionBody(
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_e2e_apply_change',
              type: 'function',
              function: {
                name: 'apply_change',
                arguments: JSON.stringify({ summary, approved: true }),
              },
            },
          ],
        },
        'tool_calls',
      ),
    );
    return;
  }

  stats.pipelineCalls += 1;
  stats.completions += 1;
  const answer = containsMarker(messages, '[E2E_PII_OUTPUT]') ? PII_ANSWER : ANSWER;
  sendJson(
    response,
    200,
    completionBody({ role: 'assistant', content: JSON.stringify({ text: answer }) }),
  );
}

const server = createServer({ cert: tlsCert, key: tlsKey }, async (request, response) => {
  const url = new URL(request.url ?? '/', 'https://mock.invalid');
  try {
    if (request.method === 'GET' && url.pathname === '/healthz') {
      sendJson(response, 200, { status: 'ok' });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
      sendJson(response, 200, jwks);
      return;
    }
    if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
      sendJson(response, 200, {
        issuer: ISSUER,
        jwks_uri: `${ISSUER}/.well-known/jwks.json`,
        response_types_supported: ['id_token'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/_e2e/stats') {
      sendJson(response, 200, { ...stats, audience: AUDIENCE });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/_e2e/reset') {
      resetStats();
      sendJson(response, 200, { status: 'reset' });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
      await handleCompletions(request, response);
      return;
    }
    sendJson(response, 404, { error: { message: 'not found' } });
  } catch (error) {
    process.stderr.write(`mock error: ${error instanceof Error ? error.stack : String(error)}\n`);
    if (!response.headersSent) sendJson(response, 500, { error: { message: 'mock failure' } });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write(`mock listening on ${PORT}\n`);
});
