/**
 * Minimal HTTP/HTTPS clients over Node built-ins.
 *
 * The ALB is reached as 127.0.0.1:<published port> with the load balancer's DNS name in
 * the Host header: Floci binds listener port 80 inside its container and selects a load
 * balancer by host, while the harness publishes that port dynamically. The mock sidecar
 * is reached over HTTPS with the test CA, exactly as the generated client does.
 */

import { request as httpRequestRaw } from 'node:http';
import { request as httpsRequestRaw } from 'node:https';

/**
 * @typedef {object} Reply
 * @property {number} status
 * @property {Record<string, string | string[] | undefined>} headers
 * @property {string} text
 * @property {any} json
 */

/** @param {string} text */
function tryJson(text) {
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {{ host?: string, port: number, path?: string, method?: string, headers?: Record<string, string>, body?: unknown, ca?: string, timeoutMs?: number }} options
 * @returns {Promise<Reply>}
 */
function requestWith(options) {
  const host = options.host ?? '127.0.0.1';
  const method = options.method ?? 'GET';
  const path = options.path ?? '/';
  const headers = { ...options.headers };
  let payload;
  if (options.body !== undefined) {
    payload = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    const hasType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type');
    if (!hasType) headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(payload));
  }

  const timeoutMs = options.timeoutMs ?? 20_000;
  const send = options.ca === undefined ? httpRequestRaw : httpsRequestRaw;
  const requestOptions = {
    host,
    port: options.port,
    path,
    method,
    headers,
    timeout: timeoutMs,
    ...(options.ca === undefined ? {} : { ca: options.ca, rejectUnauthorized: true }),
  };

  return new Promise((resolve, reject) => {
    const request = send(requestOptions, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          text,
          json: tryJson(text),
        });
      });
      response.on('error', reject);
    });
    request.on('timeout', () =>
      request.destroy(new Error(`request timed out after ${timeoutMs}ms`)),
    );
    request.on('error', reject);
    if (payload !== undefined) request.write(payload);
    request.end();
  });
}

/**
 * @param {{ port: number, path?: string, method?: string, headers?: Record<string, string>, body?: unknown, timeoutMs?: number }} options
 */
export function httpJson(options) {
  return requestWith(options);
}

/**
 * @param {{ port: number, path?: string, method?: string, headers?: Record<string, string>, body?: unknown, ca: string, timeoutMs?: number }} options
 */
export function httpsJson(options) {
  return requestWith(options);
}

/**
 * Call the deployed app through the ALB's listener.
 *
 * @param {{ albPort: number, lbHost: string }} target
 * @param {string} path
 * @param {{ method?: string, body?: unknown, token?: string, headers?: Record<string, string>, timeoutMs?: number }} [options]
 */
export function albCall(target, path, options = {}) {
  const headers = { host: target.lbHost, ...options.headers };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  return httpJson({
    port: target.albPort,
    path,
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body: options.body,
    timeoutMs: options.timeoutMs,
  });
}

/**
 * Call a control endpoint on the mock sidecar from the host.
 *
 * @param {{ mockPort: number, caPem: string }} target
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [options]
 */
export function mockCall(target, path, options = {}) {
  return httpsJson({
    port: target.mockPort,
    path,
    method: options.method ?? 'GET',
    body: options.body,
    ca: target.caPem,
  });
}
