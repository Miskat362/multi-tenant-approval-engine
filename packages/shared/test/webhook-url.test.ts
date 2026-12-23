import { describe, expect, it } from 'vitest';
import { CreateWebhookEndpointSchema, getWebhookUrlValidationError } from '../src';

describe('webhook URL validation', () => {
  it.each([
    'https://hooks.example.com/webhook',
    'https://hooks.example.com:8443/webhook?source=aegis',
    'https://8.8.8.8/webhook',
    'https://[2606:4700:4700::1111]/webhook',
  ])('accepts %s', (url) => {
    expect(getWebhookUrlValidationError(url)).toBeNull();
  });

  it.each([
    ['HTTP URL', 'http://hooks.example.com/webhook'],
    ['non-HTTP scheme', 'ftp://hooks.example.com/webhook'],
    ['credentials in URL', 'https://user:pass@hooks.example.com/webhook'],
    ['username only', 'https://user@hooks.example.com/webhook'],
    ['fragment', 'https://hooks.example.com/webhook#section'],
    ['empty fragment', 'https://hooks.example.com/webhook#'],
    ['localhost', 'https://localhost/webhook'],
    ['localhost with case', 'https://LOCALHOST/webhook'],
    ['localhost trailing dot', 'https://localhost./webhook'],
    ['.localhost subdomain', 'https://api.localhost/webhook'],
    ['.local domain', 'https://printer.local/webhook'],
    ['.internal domain', 'https://metadata.google.internal/computeMetadata/v1'],
    ['loopback literal', 'https://127.0.0.1/webhook'],
    ['private 10/8 literal', 'https://10.0.0.1/webhook'],
    ['private 172.16/12 literal', 'https://172.16.0.1/webhook'],
    ['private 192.168/16 literal', 'https://192.168.1.1/webhook'],
    ['link-local metadata literal', 'https://169.254.169.254/latest/meta-data'],
    ['CGNAT literal', 'https://100.64.0.1/webhook'],
    ['IPv6 loopback literal', 'https://[::1]/webhook'],
    ['IPv6 link-local literal', 'https://[fe80::1]/webhook'],
    ['IPv4-mapped private literal', 'https://[::ffff:127.0.0.1]/webhook'],
    ['NAT64 metadata literal', 'https://[64:ff9b::169.254.169.254]/webhook'],
    ['decimal integer IPv4 encoding', 'https://2130706433/webhook'],
    ['hex IPv4 encoding', 'https://0x7f000001/webhook'],
    ['octal IPv4 encoding', 'https://0177.0.0.1/webhook'],
    ['shorthand IPv4 encoding', 'https://127.1/webhook'],
    ['malformed URL', 'not-a-url'],
  ])('rejects %s', (_label, url) => {
    expect(getWebhookUrlValidationError(url)).not.toBeNull();
  });

  it('rejects the same bad URLs through CreateWebhookEndpointSchema', () => {
    expect(() =>
      CreateWebhookEndpointSchema.parse({
        url: 'http://hooks.example.com/webhook',
        subscribedEvents: ['request.approved'],
      }),
    ).toThrow();

    expect(() =>
      CreateWebhookEndpointSchema.parse({
        url: 'https://169.254.169.254/latest/meta-data',
        subscribedEvents: ['request.approved'],
      }),
    ).toThrow();
  });

  it('parses a valid endpoint and strips any client-supplied secret', () => {
    const parsed = CreateWebhookEndpointSchema.parse({
      url: 'https://hooks.example.com/webhook',
      subscribedEvents: ['request.approved'],
      secret: 'client-chosen-secret-value',
    });

    expect(parsed).toEqual({
      url: 'https://hooks.example.com/webhook',
      subscribedEvents: ['request.approved'],
    });
  });
});
