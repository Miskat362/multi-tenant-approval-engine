import { parseWebhookSecretKey } from '@approval-engine/shared/server';
import {
  DEFAULT_JWT_AUDIENCE,
  DEFAULT_JWT_EXPIRES_IN,
  DEFAULT_JWT_ISSUER,
  jwtExpirySeconds,
} from './lib/auth';

export type CookieSameSite = 'lax' | 'strict' | 'none';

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
  trustProxy: boolean | number;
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

function parseTrustProxy(raw: string | undefined): boolean | number {
  if (raw === undefined || raw === 'false') {
    return false;
  }
  if (raw === 'true') {
    return true;
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number(raw);
    if (Number.isSafeInteger(hops)) {
      return hops === 0 ? false : hops;
    }
  }
  throw new Error('TRUST_PROXY must be true, false, or a non-negative hop count');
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
    isProduction,
  };
}
