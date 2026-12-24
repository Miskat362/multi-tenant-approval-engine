import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import type { DbInstance, UserTenantSummary } from '@approval-engine/db';
import { loadEnv, validateWebOrigin, type CookieSameSite, type TrustProxyConfig } from './env';
import { getDummyPasswordHash, jwtExpirySeconds } from './lib/auth';
import { AppError, getPgErrorCode } from './lib/errors';
import { makeCsrfHook } from './plugins/csrf';
import type { LoadTenantContextFn } from './plugins/rbac';
import { registerAuditRoutes } from './routes/audit';
import { registerAuthRoutes } from './routes/auth';
import { registerMembersRoutes } from './routes/members';
import { registerPoliciesRoutes } from './routes/policies';
import { registerRequestsRoutes } from './routes/requests';
import { registerRolesRoutes } from './routes/roles';
import { registerWebhooksRoutes } from './routes/webhooks';

export interface AppDeps {
  jwtSecret?: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  jwtExpiresIn?: string;
  auditCheckpointKey?: string;
  webhookSecretKey?: string;
  webOrigin?: string;
  cookieSameSite?: CookieSameSite;
  cookieSecure?: boolean;
  trustProxy?: TrustProxyConfig;
  authIpRateLimitMax?: number;
  isProduction?: boolean;
  db?: DbInstance;
  getUserTenantsFn?: (userId: string) => Promise<UserTenantSummary[]>;
  loadTenantContextFn?: LoadTenantContextFn;
  skipDbStartupCheck?: boolean;
  loggerStream?: { write(msg: string): void };
}

export async function buildApp(deps: AppDeps = {}): Promise<FastifyInstance> {
  const env = loadEnv();
  const jwtSecret = deps.jwtSecret ?? env.jwtSecret;
  const jwtIssuer = deps.jwtIssuer ?? env.jwtIssuer;
  const jwtAudience = deps.jwtAudience ?? env.jwtAudience;
  const jwtExpiresIn = deps.jwtExpiresIn ?? env.jwtExpiresIn;
  const cookieMaxAgeSeconds = jwtExpirySeconds(jwtExpiresIn);
  const auditCheckpointKey = deps.auditCheckpointKey ?? env.auditCheckpointKey;
  const webhookSecretKey = deps.webhookSecretKey ?? env.webhookSecretKey;
  const webOrigin = validateWebOrigin(deps.webOrigin ?? env.webOrigin);
  const cookieSameSite = deps.cookieSameSite ?? env.cookieSameSite;
  const cookieSecure =
    deps.cookieSecure ??
    (deps.isProduction !== undefined ? deps.isProduction : env.cookieSecure);
  if (cookieSameSite === 'none' && !cookieSecure) {
    throw new Error('COOKIE_SAMESITE=none requires COOKIE_SECURE=true');
  }
  const trustProxy = deps.trustProxy ?? env.trustProxy;
  const authIpRateLimitMax = deps.authIpRateLimitMax ?? env.authIpRateLimitMax;
  const trustProxyOption =
    typeof trustProxy === 'number'
      ? (_address: string, hop: number): boolean => hop < trustProxy
      : trustProxy;

  await getDummyPasswordHash();

  const app = Fastify({
    trustProxy: trustProxyOption,
    logger: deps.loggerStream
      ? { level: 'info', stream: deps.loggerStream }
      : deps.skipDbStartupCheck
        ? false
        : true,
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: webOrigin,
    credentials: true,
  });
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    errorResponseBuilder: (_request, context) =>
      new AppError(429, 'ERR_RATE_LIMITED', 'Too many requests', {
        retryAfterSeconds: Math.ceil(context.ttl / 1000),
      }),
  });
  app.addHook(
    'onRequest',
    makeCsrfHook(webOrigin, jwtSecret, { issuer: jwtIssuer, audience: jwtAudience }),
  );

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: 'ERR_VALIDATION',
          message: 'Validation failed',
          details: error.flatten(),
        },
      });
    }
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          details: error.details,
        },
      });
    }
    const pgCode = getPgErrorCode(error);
    if (pgCode === '23505') {
      return reply.status(409).send({
        error: {
          code: 'ERR_CONFLICT',
          message: 'Resource already exists',
        },
      });
    }
    if (pgCode === '42501') {
      return reply.status(403).send({
        error: {
          code: 'ERR_DB_POLICY_VIOLATION',
          message: 'Database security policy rejected this operation',
        },
      });
    }

    request.log.error(error);
    return reply.status(500).send({
      error: {
        code: 'ERR_INTERNAL',
        message: 'Internal server error',
      },
    });
  });

  app.get('/health', async () => ({ status: 'ok' }));

  const jwtRouteDeps = {
    jwtSecret,
    jwtIssuer,
    jwtAudience,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  };

  await registerAuthRoutes(app, {
    jwtSecret,
    jwtIssuer,
    jwtAudience,
    jwtExpiresIn,
    cookieSameSite,
    cookieSecure,
    cookieMaxAgeSeconds,
    authIpRateLimitMax,
    db: deps.db,
    getUserTenantsFn: deps.getUserTenantsFn,
  });

  await registerRolesRoutes(app, jwtRouteDeps);

  await registerMembersRoutes(app, jwtRouteDeps);

  await registerPoliciesRoutes(app, jwtRouteDeps);

  await registerRequestsRoutes(app, jwtRouteDeps);

  await registerAuditRoutes(app, {
    ...jwtRouteDeps,
    auditCheckpointKey,
  });

  await registerWebhooksRoutes(app, {
    ...jwtRouteDeps,
    webhookSecretKey,
  });

  return app;
}
