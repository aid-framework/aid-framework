import type { Span } from '@opentelemetry/api';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ATTRIBUTES,
  CONTENT_ENV,
  configureContentPolicy,
  contentCaptureEnabled,
  MAX_CONTENT_CHARS,
  MAX_CONTENT_MAX_CHARS,
  recordContent,
} from '../src/index.js';

function recordingSpan(): { span: Span; attributes: Map<string, unknown> } {
  const attributes = new Map<string, unknown>();
  const span = {
    setAttribute(key: string, value: unknown) {
      attributes.set(key, value);
      return this;
    },
  } as unknown as Span;
  return { span, attributes };
}

afterEach(() => {
  configureContentPolicy();
  delete process.env[CONTENT_ENV];
});

describe('spec-declared content policy', () => {
  it('makes content: none authoritative over AID_TRACE_CONTENT', () => {
    process.env[CONTENT_ENV] = '1';
    configureContentPolicy({ content: 'none' });
    expect(contentCaptureEnabled()).toBe(false);
    const { span, attributes } = recordingSpan();
    recordContent(span, { inputText: 'hidden', outputText: 'hidden' });
    expect(attributes.size).toBe(0);
  });

  it('captures redacted content without the environment switch and bounds it', () => {
    delete process.env[CONTENT_ENV];
    configureContentPolicy({ content: 'redacted', maxChars: 5 });
    expect(contentCaptureEnabled()).toBe(true);
    const { span, attributes } = recordingSpan();
    recordContent(span, { inputText: 'abcdefghij', outputText: 'ok' });
    expect(attributes.get(ATTRIBUTES.inputText)).toBe('abcde');
    expect(attributes.get(ATTRIBUTES.outputText)).toBe('ok');
    expect(attributes.get(ATTRIBUTES.contentTruncated)).toBe(true);
    expect(attributes.get(ATTRIBUTES.contentTruncatedFields)).toEqual(['input']);
  });

  it('defaults redacted content to MAX_CONTENT_CHARS and validates arguments', () => {
    configureContentPolicy({ content: 'redacted' });
    const { span, attributes } = recordingSpan();
    const long = 'y'.repeat(MAX_CONTENT_CHARS + 10);
    recordContent(span, { inputText: long });
    expect(attributes.get(ATTRIBUTES.inputText)).toBe('y'.repeat(MAX_CONTENT_CHARS));

    configureContentPolicy({ content: 'redacted', maxChars: MAX_CONTENT_MAX_CHARS });
    expect(() => configureContentPolicy({ content: 'raw' as never })).toThrow(/observability/);
    expect(() => configureContentPolicy({ maxChars: 0 })).toThrow(/observability/);
    expect(() => configureContentPolicy({ maxChars: 64001 })).toThrow(/observability/);
    expect(() => configureContentPolicy({ maxChars: 1.5 })).toThrow(/observability/);
  });

  it('restores legacy environment behavior when reset', () => {
    configureContentPolicy({ content: 'none' });
    delete process.env[CONTENT_ENV];
    configureContentPolicy();
    expect(contentCaptureEnabled()).toBe(false);
    process.env[CONTENT_ENV] = 'on';
    expect(contentCaptureEnabled()).toBe(true);
  });
});
