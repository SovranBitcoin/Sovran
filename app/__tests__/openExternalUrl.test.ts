/**
 * Pure validator behind `openExternalUrl`. Locks the scheme allowlist so a
 * regression that lets `javascript:` / `file:` / `intent:` reach the native
 * opener fails this test, not user devices.
 */

import { validateExternalUrl, withWebScheme } from '@/shared/lib/url';

describe('validateExternalUrl', () => {
  it.each([
    'https://example.com',
    'http://example.com/path?q=1',
    'mailto:hello@example.com',
    'tel:+15551234567',
  ])('accepts allowed scheme: %s', (raw) => {
    const r = validateExternalUrl(raw);
    expect(r.isOk()).toBe(true);
  });

  it.each([
    ['javascript:alert(1)', 'javascript:'],
    ['file:///etc/passwd', 'file:'],
    ['data:text/html,<script>', 'data:'],
    ['intent://x#Intent;end', 'intent:'],
    ['ftp://example.com/file', 'ftp:'],
  ])('rejects disallowed scheme: %s', (raw, scheme) => {
    const r = validateExternalUrl(raw);
    expect(r.isErr()).toBe(true);
    if (r.isErr()) {
      expect(r.error).toEqual({ type: 'unsupported-scheme', scheme });
    }
  });

  it.each(['', 'not a url', '://no-scheme'])('rejects unparseable input: %s', (raw) => {
    const r = validateExternalUrl(raw);
    expect(r.isErr()).toBe(true);
    if (r.isErr()) {
      expect(r.error.type === 'invalid-url' || r.error.type === 'unsupported-scheme').toBe(true);
    }
  });
});

describe('withWebScheme', () => {
  it.each([
    ['httpbin.org', 'https://httpbin.org'],
    ['httpsite.example/about', 'https://httpsite.example/about'],
    ['example.com', 'https://example.com'],
    ['https://example.com', 'https://example.com'],
    ['http://example.com', 'http://example.com'],
    ['HTTPS://Example.com', 'HTTPS://Example.com'],
  ])('%s opens as %s', (raw, expected) => {
    expect(withWebScheme(raw)).toBe(expected);
    expect(validateExternalUrl(withWebScheme(raw)).isOk()).toBe(true);
  });

  it.each([
    ['httpbin.org', 'httpbin.org'],
    // Already has a web scheme, so the parser repairs the slash; a prefix would make the host "https".
    ['https:/example.com', 'example.com'],
    ['HTTP:example.com', 'example.com'],
  ])('%s opens on host %s', (raw, host) => {
    expect(validateExternalUrl(withWebScheme(raw))._unsafeUnwrap().hostname).toBe(host);
  });
});
