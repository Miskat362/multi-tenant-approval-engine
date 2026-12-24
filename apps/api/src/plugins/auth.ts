import type { FastifyReply, FastifyRequest } from 'fastify';
import type { CookieSameSite } from '../env';
import {
  AUTH_COOKIE_NAME,
  verifyAccessToken,
  type AccessTokenPayload,
  type JwtConfig,
} from '../lib/auth';
import { AppError } from '../lib/errors';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: {
      userId: string;
      activeTenantId: string;
    };
  }
}

export interface AuthCookieConfig {
  sameSite: CookieSameSite;
  secure: boolean;
  maxAgeSeconds: number;
}

export function getBearerToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice('Bearer '.length).trim();
    if (bearer.length > 0) {
      return bearer;
    }
  }
  return null;
}

export function extractToken(request: FastifyRequest): string | null {
  const bearer = getBearerToken(request);
  if (bearer) {
    return bearer;
  }
  const cookieToken = request.cookies?.[AUTH_COOKIE_NAME];
  return typeof cookieToken === 'string' && cookieToken.length > 0 ? cookieToken : null;
}

export function makeAuthenticateHook(jwtSecret: string, jwtOptions?: Partial<JwtConfig>) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const token = extractToken(request);
    if (!token) {
      throw new AppError(401, 'ERR_UNAUTHORIZED', 'Authentication required');
    }

    let claims: AccessTokenPayload;
    try {
      claims = await verifyAccessToken(token, jwtSecret, jwtOptions);
    } catch {
      throw new AppError(401, 'ERR_UNAUTHORIZED', 'Invalid or expired authentication token');
    }

    request.auth = {
      userId: claims.sub,
      activeTenantId: claims.activeTenantId,
    };
  };
}

export function setAuthCookie(
  reply: FastifyReply,
  token: string,
  config: AuthCookieConfig,
): void {
  reply.setCookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: config.sameSite,
    secure: config.secure,
    path: '/',
    maxAge: config.maxAgeSeconds,
  });
}

export function clearAuthCookie(reply: FastifyReply, config: AuthCookieConfig): void {
  reply.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: config.sameSite,
    secure: config.secure,
    path: '/',
  });
}
