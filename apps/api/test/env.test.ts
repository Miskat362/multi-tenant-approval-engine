import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/env';

const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.AUDIT_CHECKPOINT_KEY = 'k'.repeat(32);
  process.env.WEBHOOK_SECRET_KEY = TEST_WEBHOOK_SECRET_KEY;
  delete process.env.JWT_SECRET;
  delete process.env.NODE_ENV;
  delete process.env.WEBHOOK_ALLOW_PRIVATE;
  delete process.env.COOKIE_SAMESITE;
  delete process.env.COOKIE_SECURE;
  delete process.env.WEB_ORIGIN;
  delete process.env.TRUST_PROXY;
  delete process.env.AUTH_IP_RATE_LIMIT_MAX;
  delete process.env.JWT_ISSUER;
  delete process.env.JWT_AUDIENCE;
  delete process.env.JWT_EXPIRES_IN;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, originalEnv);
});

describe('loadEnv audit checkpoint key', () => {
  it('fails fast when AUDIT_CHECKPOINT_KEY is missing or shorter than 32 bytes', () => {
    delete process.env.AUDIT_CHECKPOINT_KEY;
    expect(() => loadEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);

    process.env.AUDIT_CHECKPOINT_KEY = 'too-short';
    expect(() => loadEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);

    process.env.AUDIT_CHECKPOINT_KEY = 'é'.repeat(15);
    expect(() => loadEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);
  });

  it('accepts a key of at least 32 bytes', () => {
    const key = 'k'.repeat(32);
    process.env.AUDIT_CHECKPOINT_KEY = key;
    expect(loadEnv().auditCheckpointKey).toBe(key);
  });
});

describe('loadEnv webhook config', () => {
  it('fails fast when WEBHOOK_SECRET_KEY is missing or not a base64 32-byte key', () => {
    delete process.env.WEBHOOK_SECRET_KEY;
    expect(() => loadEnv()).toThrow(/WEBHOOK_SECRET_KEY/);

    process.env.WEBHOOK_SECRET_KEY = 'not-base64';
    expect(() => loadEnv()).toThrow(/WEBHOOK_SECRET_KEY/);

    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(16).toString('base64');
    expect(() => loadEnv()).toThrow(/WEBHOOK_SECRET_KEY/);
  });

  it('accepts a base64-encoded 32-byte key', () => {
    process.env.WEBHOOK_SECRET_KEY = TEST_WEBHOOK_SECRET_KEY;
    expect(loadEnv().webhookSecretKey).toBe(TEST_WEBHOOK_SECRET_KEY);
  });

  it('refuses to start in production when WEBHOOK_ALLOW_PRIVATE is true', () => {
    process.env.JWT_SECRET = 'production-jwt-secret-at-least-32-characters';
    process.env.NODE_ENV = 'production';
    process.env.WEBHOOK_ALLOW_PRIVATE = 'true';

    expect(() => loadEnv()).toThrow(/WEBHOOK_ALLOW_PRIVATE/);

    process.env.NODE_ENV = 'development';
    expect(loadEnv().webhookAllowPrivate).toBe(true);
  });
});

describe('loadEnv auth hardening config', () => {
  it('defaults cookie SameSite to lax and Secure based on NODE_ENV', () => {
    process.env.NODE_ENV = 'development';
    const dev = loadEnv();
    expect(dev.cookieSameSite).toBe('lax');
    expect(dev.cookieSecure).toBe(false);

    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'production-jwt-secret-at-least-32-characters';
    const prod = loadEnv();
    expect(prod.cookieSameSite).toBe('lax');
    expect(prod.cookieSecure).toBe(true);
  });

  it('accepts explicit cookie settings and rejects invalid values', () => {
    process.env.COOKIE_SAMESITE = 'strict';
    process.env.COOKIE_SECURE = 'true';
    const env = loadEnv();
    expect(env.cookieSameSite).toBe('strict');
    expect(env.cookieSecure).toBe(true);

    process.env.COOKIE_SAMESITE = 'invalid';
    expect(() => loadEnv()).toThrow(/COOKIE_SAMESITE/);

    process.env.COOKIE_SAMESITE = 'lax';
    process.env.COOKIE_SECURE = 'yes';
    expect(() => loadEnv()).toThrow(/COOKIE_SECURE/);
  });

  it('refuses SameSite=none without Secure', () => {
    process.env.COOKIE_SAMESITE = 'none';
    process.env.COOKIE_SECURE = 'false';
    expect(() => loadEnv()).toThrow(/COOKIE_SAMESITE=none requires COOKIE_SECURE=true/i);

    process.env.COOKIE_SECURE = 'true';
    expect(loadEnv().cookieSameSite).toBe('none');
  });

  it('validates WEB_ORIGIN as a single valid origin with no path', () => {
    expect(loadEnv().webOrigin).toBe('http://localhost:3000');

    process.env.WEB_ORIGIN = 'https://app.example.com';
    expect(loadEnv().webOrigin).toBe('https://app.example.com');

    for (const invalid of [
      '*',
      'http://localhost:3000,https://app.example.com',
      'https://app.example.com/path',
      'https://app.example.com/',
      'https://app.example.com?x=1',
      'not-a-url',
      'ftp://app.example.com',
      'https://user:pass@app.example.com',
    ]) {
      process.env.WEB_ORIGIN = invalid;
      expect(() => loadEnv(), invalid).toThrow(/WEB_ORIGIN/);
    }
  });

  it('parses TRUST_PROXY hop count or CIDR list and rejects unsafe true', () => {
    expect(loadEnv().trustProxy).toBe(false);

    process.env.TRUST_PROXY = '2';
    expect(loadEnv().trustProxy).toBe(2);

    process.env.TRUST_PROXY = '0';
    expect(loadEnv().trustProxy).toBe(false);

    process.env.TRUST_PROXY = '10.0.0.0/8, 192.168.1.0/24';
    expect(loadEnv().trustProxy).toBe('10.0.0.0/8, 192.168.1.0/24');

    process.env.TRUST_PROXY = 'loopback';
    expect(loadEnv().trustProxy).toBe('loopback');

    for (const invalid of ['true', 'yes', '-1', '1.5', '10.0.0.0/33', 'not-an-ip']) {
      process.env.TRUST_PROXY = invalid;
      expect(() => loadEnv(), invalid).toThrow(/TRUST_PROXY/);
    }
  });

  it('loads AUTH_IP_RATE_LIMIT_MAX with a default of 30 req/min', () => {
    expect(loadEnv().authIpRateLimitMax).toBe(30);

    process.env.AUTH_IP_RATE_LIMIT_MAX = '45';
    expect(loadEnv().authIpRateLimitMax).toBe(45);

    for (const invalid of ['0', '-1', '1.5', 'abc']) {
      process.env.AUTH_IP_RATE_LIMIT_MAX = invalid;
      expect(() => loadEnv(), invalid).toThrow(/AUTH_IP_RATE_LIMIT_MAX/);
    }
  });

  it('requires JWT_SECRET to be at least 32 bytes and validates JWT claims env', () => {
    process.env.JWT_SECRET = 'a'.repeat(31);
    expect(() => loadEnv()).toThrow(/JWT_SECRET/);

    process.env.JWT_SECRET = 'é'.repeat(16); // 16 chars, 32 UTF-8 bytes
    const defaults = loadEnv();
    expect(defaults.jwtIssuer).toBe('aegisflow-api');
    expect(defaults.jwtAudience).toBe('aegisflow-web');
    expect(defaults.jwtExpiresIn).toBe('8h');

    process.env.JWT_ISSUER = 'custom-issuer';
    process.env.JWT_AUDIENCE = 'custom-audience';
    process.env.JWT_EXPIRES_IN = '15m';
    const custom = loadEnv();
    expect(custom.jwtIssuer).toBe('custom-issuer');
    expect(custom.jwtAudience).toBe('custom-audience');
    expect(custom.jwtExpiresIn).toBe('15m');

    process.env.JWT_EXPIRES_IN = 'forever';
    expect(() => loadEnv()).toThrow(/JWT_EXPIRES_IN/);
  });
});
