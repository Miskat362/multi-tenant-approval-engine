import { isIP } from 'node:net';
import { parseWebhookSecretKey } from '@approval-engine/shared/server';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_EXPIRES_IN,
  DEFAULT_JWT_ISSUER,
  jwtExpirySeconds,
} from './lib/auth';

export type CookieSameSite = 'lax' | 'strict' | 'none';
export type TrustProxyConfig = false | number | string;

export interface ApiEnv {
  port: number;
  host: string;
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  jwtExpiresIn: string;
  auditCheckpointKey: string;
  webhookSecretKey: string;
  webhookAllowPrivate: boolean;
  webOrigin: string;
  cookieSameSite: CookieSameSite;
  cookieSecure: boolean;
  trustProxy: TrustProxyConfig;
  authIpRateLimitMax: number;
  isProduction: boolean;
}

export function validateWebOrigin(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('WEB_ORIGIN must be a single valid origin');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('WEB_ORIGIN must use http or https');
  }
  if (url.origin !== value) {
    throw new Error('WEB_ORIGIN must be an origin with no path, query, fragment, or trailing slash');
  }
  return value;
}

function parseCookieSameSite(raw: string): CookieSameSite {
  const value = raw.toLowerCase();
  if (value !== 'lax' && value !== 'strict' && value !== 'none') {
    throw new Error('COOKIE_SAMESITE must be one of lax, strict, or none');
  }
  return value;
}

function parseBooleanEnv(name: string, raw: string): boolean {
  if (raw === 'true') {
    return true;
  }
  if (raw === 'false') {
    return false;
  }
  throw new Error(`${name} must be true or false`);
}

const TRUST_PROXY_NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

function isValidTrustProxyEntry(entry: string): boolean {
  if (TRUST_PROXY_NAMED_RANGES.has(entry)) {
    return true;
  }
  const slash = entry.indexOf('/');
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const version = isIP(address);
  if (version === 0) {
    return false;
  }
  if (slash === -1) {
    return true;
  }
  const prefix = entry.slice(slash + 1);
  if (!/^\d+$/.test(prefix)) {
    return false;
  }
  const prefixLength = Number(prefix);
  return prefixLength >= 0 && prefixLength <= (version === 6 ? 128 : 32);
}

function parseTrustProxy(raw: string | undefined): TrustProxyConfig {
  if (raw === undefined || raw === 'false') {
    return false;
  }
  const value = raw.trim();
  if (value === 'true') {
    throw new Error(
      'TRUST_PROXY must be false, a positive hop count, or a CIDR list (do not use true)',
    );
  }
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (Number.isSafeInteger(hops)) {
      return hops === 0 ? false : hops;
    }
  }
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length === 0 || entries.some((entry) => !entry || !isValidTrustProxyEntry(entry))) {
    throw new Error(
      'TRUST_PROXY must be false, a positive hop count, or a comma-separated CIDR list',
    );
  }
  return entries.join(', ');
}

function parsePositiveIntEnv(name: string, raw: string | undefined, fallback: number): number {
  const value = raw === undefined ? String(fallback) : raw.trim();
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseNonEmptyEnv(name: string, raw: string | undefined, fallback: string): string {
  const value = (raw ?? fallback).trim();
  if (!value) {
    throw new Error(`${name} must not be empty`);
  }
  return value;
}

export function loadEnv(): ApiEnv {
  const isProduction = process.env.NODE_ENV === 'production';
  const jwtSecret =
    process.env.JWT_SECRET ?? (isProduction ? '' : 'dev-only-change-this-32-char-secret-key');

  if (Buffer.byteLength(jwtSecret, 'utf8') < 32) {
    throw new Error('JWT_SECRET must be at least 32 bytes long');
  }

  const jwtIssuer = parseNonEmptyEnv('JWT_ISSUER', process.env.JWT_ISSUER, DEFAULT_JWT_ISSUER);
  const jwtAudience = parseNonEmptyEnv(
    'JWT_AUDIENCE',
    process.env.JWT_AUDIENCE,
    DEFAULT_JWT_AUDIENCE,
  );
  const jwtExpiresIn = parseNonEmptyEnv(
    'JWT_EXPIRES_IN',
    process.env.JWT_EXPIRES_IN,
    DEFAULT_JWT_EXPIRES_IN,
  );
  jwtExpirySeconds(jwtExpiresIn);

  const auditCheckpointKey = process.env.AUDIT_CHECKPOINT_KEY ?? '';
  if (Buffer.byteLength(auditCheckpointKey, 'utf8') < 32) {
    throw new Error('AUDIT_CHECKPOINT_KEY must be set and at least 32 bytes long');
  }

  const webhookAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE === 'true';
  if (isProduction && webhookAllowPrivate) {
    throw new Error('WEBHOOK_ALLOW_PRIVATE must not be enabled when NODE_ENV=production');
  }

  const webhookSecretKey = process.env.WEBHOOK_SECRET_KEY ?? '';
  try {
    parseWebhookSecretKey(webhookSecretKey);
  } catch {
    throw new Error('WEBHOOK_SECRET_KEY must be a base64-encoded 32-byte key');
  }

  const webOrigin = validateWebOrigin(process.env.WEB_ORIGIN ?? 'http://localhost:3000');
  const cookieSameSite = parseCookieSameSite(process.env.COOKIE_SAMESITE ?? 'lax');
  const cookieSecure =
    process.env.COOKIE_SECURE === undefined
      ? isProduction
      : parseBooleanEnv('COOKIE_SECURE', process.env.COOKIE_SECURE);
  if (cookieSameSite === 'none' && !cookieSecure) {
    throw new Error('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
  }
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  const authIpRateLimitMax = parsePositiveIntEnv(
    'AUTH_IP_RATE_LIMIT_MAX',
    process.env.AUTH_IP_RATE_LIMIT_MAX,
    30,
  );

  return {
    port: Number(process.env.API_PORT ?? '4000'),
    host: process.env.API_HOST ?? '0.0.0.0',
    jwtSecret,
    jwtIssuer,
    jwtAudience,
    jwtExpiresIn,
    auditCheckpointKey,
    webhookSecretKey,
    webhookAllowPrivate,
    webOrigin,
    cookieSameSite,
    cookieSecure,
    trustProxy,
    authIpRateLimitMax,
    isProduction,
  };
}
