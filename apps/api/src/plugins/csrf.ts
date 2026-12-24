import type { FastifyReply, FastifyRequest } from 'fastify';
import { AUTH_COOKIE_NAME, verifyAccessToken, type JwtConfig } from '../lib/auth';
import { AppError } from '../lib/errors';
import { getBearerToken } from './auth';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const COOKIE_SETTER_PATHS = new Set(['/api/v1/auth/login', '/api/v1/auth/register']);

function getRequestOrigin(request: FastifyRequest): string | null {
  const origin = request.headers.origin;
  if (origin !== undefined) {
    return typeof origin === 'string' ? origin : null;
  }
  const referer = request.headers.referer;
  if (typeof referer !== 'string') {
    return null;
  }
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

export function makeCsrfHook(
  webOrigin: string,
  jwtSecret: string,
  jwtOptions?: Partial<JwtConfig>,
) {
  return async function csrfProtection(
    request: FastifyRequest,
    _reply: FastifyReply,
  ): Promise<void> {
    if (!UNSAFE_METHODS.has(request.method.toUpperCase())) {
      return;
    }

    const path = request.url.split('?')[0] ?? '';
    const setsAuthCookie = COOKIE_SETTER_PATHS.has(path);
    if (!setsAuthCookie) {
      const usesCookie = Boolean(request.cookies?.[AUTH_COOKIE_NAME]);
      if (!usesCookie) {
        return;
      }

      const bearer = getBearerToken(request);
      if (bearer) {
        try {
          await verifyAccessToken(bearer, jwtSecret, jwtOptions);
          return;
        } catch {
          // An invalid Bearer header must not exempt a cookie-authenticated request.
        }
      }
    }

    if (getRequestOrigin(request) !== webOrigin) {
      throw new AppError(403, 'ERR_CSRF', 'Cross-site request blocked');
    }
  };
}
