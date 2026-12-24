import type { FastifyInstance } from 'fastify';
import {
  CreateRequestSchema,
  DecideStepSchema,
  VersionedActionSchema,
} from '@approval-engine/shared';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor } from '../plugins/rbac';
import {
  cancelRequest,
  createDraftRequest,
  decideRequestStep,
  getRequestDetail,
  listVisibleRequests,
  submitRequest,
} from '../services/request.service';
import type { RbacRoutesDeps } from './roles';

export async function registerRequestsRoutes(
  app: FastifyInstance,
  deps: RbacRoutesDeps,
): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret, {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
  });
  const withAuthorizedTenantTx = makeTenantExecutor({
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  app.get('/api/v1/requests', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(
      request,
      ['expense:read_own', 'expense:read_all', 'procurement:read_own', 'procurement:read_all'],
      async (tx, ctx) => {
        const requests = await listVisibleRequests(tx, ctx);
        return { requests };
      },
      'any',
    );
  });

  app.get('/api/v1/requests/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    return withAuthorizedTenantTx(
      request,
      ['expense:read_own', 'expense:read_all', 'procurement:read_own', 'procurement:read_all'],
      async (tx, ctx) => getRequestDetail(tx, ctx, id),
      'any',
    );
  });

  app.post('/api/v1/requests', { preHandler: authenticate }, async (request, reply) => {
    const body = CreateRequestSchema.parse(request.body);
    const created = await withAuthorizedTenantTx(
      request,
      [body.requestType === 'EXPENSE' ? 'expense:create' : 'procurement:create'],
      async (tx, ctx) => createDraftRequest(tx, ctx, request.ip, body),
    );

    return reply.status(201).send({ request: created });
  });

  app.post('/api/v1/requests/:id/submit', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const body = VersionedActionSchema.parse(request.body);

    const result = await withAuthorizedTenantTx(request, [], async (tx, ctx) =>
      submitRequest(tx, ctx, request.ip, id, body.expectedVersion),
    );
    return result;
  });

  app.post('/api/v1/requests/:id/decide', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const body = DecideStepSchema.parse(request.body);

    const updated = await withAuthorizedTenantTx(
      request,
      ['expense:approve', 'procurement:approve'],
      async (tx, ctx) => decideRequestStep(tx, ctx, request.ip, id, body),
      'any',
    );
    return { request: updated };
  });

  app.post('/api/v1/requests/:id/cancel', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const body = VersionedActionSchema.parse(request.body);

    const updated = await withAuthorizedTenantTx(request, [], async (tx, ctx) =>
      cancelRequest(tx, ctx, request.ip, id, body.expectedVersion),
    );
    return { request: updated };
  });
}
