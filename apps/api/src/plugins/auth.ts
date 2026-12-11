import type { FastifyReply, FastifyRequest } from 'fastify';
import { AUTH_COOKIE_NAME, verifyAccessToken, type AccessTokenPayload } from '../lib/auth';
import { AppError } from '../lib/errors';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: {
      userId: string;
      activeTenantId: string;
    };
  }
}

export function extractToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice('Bearer '.length).trim();
    if (bearer.length > 0) {
      return bearer;
    }
  }
  const cookieToken = request.cookies?.[AUTH_COOKIE_NAME];
  return typeof cookieToken === 'string' && cookieToken.length > 0 ? cookieToken : null;
}

export function makeAuthenticateHook(jwtSecret: string) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const token = extractToken(request);
    if (!token) {
      throw new AppError(401, 'ERR_UNAUTHORIZED', 'Authentication required');
    }

    let claims: AccessTokenPayload;
    try {
      claims = await verifyAccessToken(token, jwtSecret);
    } catch {
      throw new AppError(401, 'ERR_UNAUTHORIZED', 'Invalid or expired authentication token');
    }

    request.auth = {
      userId: claims.sub,
      activeTenantId: claims.activeTenantId,
    };
  };
}

export function setAuthCookie(reply: FastifyReply, token: string, isProduction: boolean): void {
  reply.setCookie(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    path: '/',
    maxAge: 60 * 60 * 12,
  });
}
