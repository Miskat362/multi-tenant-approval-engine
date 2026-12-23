import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import type { DbInstance, UserTenantSummary } from '@approval-engine/db';
import { loadEnv } from './env';
import { AppError, getPgErrorCode } from './lib/errors';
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
  auditCheckpointKey?: string;
  webhookSecretKey?: string;
  corsOrigin?: string;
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
  const auditCheckpointKey = deps.auditCheckpointKey ?? env.auditCheckpointKey;
  const webhookSecretKey = deps.webhookSecretKey ?? env.webhookSecretKey;
  const corsOrigin = deps.corsOrigin ?? env.corsOrigin;
  const isProduction = deps.isProduction ?? env.isProduction;

  const app = Fastify({
    logger: deps.loggerStream
      ? { level: 'info', stream: deps.loggerStream }
      : deps.skipDbStartupCheck
        ? false
        : true,
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: corsOrigin.split(',').map((s) => s.trim()),
    credentials: true,
  });
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
  });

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

  await registerAuthRoutes(app, {
    jwtSecret,
    isProduction,
    db: deps.db,
    getUserTenantsFn: deps.getUserTenantsFn,
  });

  await registerRolesRoutes(app, {
    jwtSecret,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  await registerMembersRoutes(app, {
    jwtSecret,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  await registerPoliciesRoutes(app, {
    jwtSecret,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  await registerRequestsRoutes(app, {
    jwtSecret,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  await registerAuditRoutes(app, {
    jwtSecret,
    auditCheckpointKey,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  await registerWebhooksRoutes(app, {
    jwtSecret,
    webhookSecretKey,
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  return app;
}
