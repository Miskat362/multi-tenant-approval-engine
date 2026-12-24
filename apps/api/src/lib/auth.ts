import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import { SignJWT, jwtVerify } from 'jose';

export interface AccessTokenPayload {
  sub: string;
  activeTenantId: string;
}

export interface JwtConfig {
  issuer: string;
  audience: string;
  expiresIn: string;
}

export const AUTH_COOKIE_NAME = 'approval_access_token';
export const DEFAULT_JWT_ISSUER = 'aegisflow-api';
export const DEFAULT_JWT_AUDIENCE = 'aegisflow-web';
export const DEFAULT_JWT_EXPIRES_IN = '8h';

export const DEFAULT_JWT_CONFIG: JwtConfig = {
  issuer: DEFAULT_JWT_ISSUER,
  audience: DEFAULT_JWT_AUDIENCE,
  expiresIn: DEFAULT_JWT_EXPIRES_IN,
};

export function jwtExpirySeconds(expiresIn: string): number {
  const match = /^(\d+)([smhd])$/.exec(expiresIn);
  if (!match) {
    throw new Error('JWT_EXPIRES_IN must be a positive duration such as 8h, 30m, or 900s');
  }
  const amount = Number(match[1]);
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 60 * 60,
    d: 24 * 60 * 60,
  };
  const seconds = amount * multipliers[match[2]!]!;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new Error('JWT_EXPIRES_IN must be a positive duration such as 8h, 30m, or 900s');
  }
  return seconds;
}

function resolveJwtConfig(options?: Partial<JwtConfig>): JwtConfig {
  return {
    issuer: options?.issuer ?? DEFAULT_JWT_CONFIG.issuer,
    audience: options?.audience ?? DEFAULT_JWT_CONFIG.audience,
    expiresIn: options?.expiresIn ?? DEFAULT_JWT_CONFIG.expiresIn,
  };
}

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id });
}

let dummyPasswordHashPromise: Promise<string> | undefined;

// Generated once at startup using the exact same hashing function/parameters as real
// passwords, with a random plaintext, and reused to equalize login failure timing.
export function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHashPromise ??= hashPassword(randomBytes(32).toString('hex'));
  return dummyPasswordHashPromise;
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    return false;
  }
}

export async function signAccessToken(
  payload: AccessTokenPayload,
  secret: string,
  options?: Partial<JwtConfig>,
): Promise<string> {
  const config = resolveJwtConfig(options);
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ activeTenantId: payload.activeTenantId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.sub)
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .setIssuedAt()
    .setExpirationTime(config.expiresIn)
    .sign(key);
}

export async function verifyAccessToken(
  token: string,
  secret: string,
  options?: Partial<JwtConfig>,
): Promise<AccessTokenPayload> {
  const config = resolveJwtConfig(options);
  const key = new TextEncoder().encode(secret);
  const { payload } = await jwtVerify(token, key, {
    algorithms: ['HS256'],
    issuer: config.issuer,
    audience: config.audience,
    requiredClaims: ['exp'],
  });
  if (typeof payload.sub !== 'string' || typeof payload.activeTenantId !== 'string') {
    throw new Error('Invalid token claims');
  }
  return {
    sub: payload.sub,
    activeTenantId: payload.activeTenantId,
  };
}
