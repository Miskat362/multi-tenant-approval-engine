import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  desc,
  eq,
  outboxEvents,
  webhookDeliveries,
  webhookEndpoints,
} from '@approval-engine/db';
import { CreateWebhookEndpointSchema, REDACTED_WEBHOOK_SECRET } from '@approval-engine/shared';
import { encryptWebhookSecret } from '@approval-engine/shared/server';
import { AppError } from '../lib/errors';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor } from '../plugins/rbac';
import { appendAuditLog } from '../services/audit.service';
import type { RbacRoutesDeps } from './roles';

export interface WebhooksRoutesDeps extends RbacRoutesDeps {
  webhookSecretKey: string;
}

export async function registerWebhooksRoutes(
  app: FastifyInstance,
  deps: WebhooksRoutesDeps,
): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret, {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
  });
  const withAuthorizedTenantTx = makeTenantExecutor({
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  app.get('/api/v1/webhooks', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(request, ['webhook:manage'], async (tx) => {
      const endpoints = await tx
        .select()
        .from(webhookEndpoints)
        .orderBy(desc(webhookEndpoints.createdAt));

      return {
        endpoints: endpoints.map((ep) => ({
          ...ep,
          secret: REDACTED_WEBHOOK_SECRET,
        })),
      };
    });
  });

  app.post('/api/v1/webhooks', { preHandler: authenticate }, async (request, reply) => {
    const body = CreateWebhookEndpointSchema.parse(request.body);

    const created = await withAuthorizedTenantTx(request, ['webhook:manage'], async (tx, ctx) => {
      const endpointId = randomUUID();
      const plaintextSecret = `whsec_${randomBytes(24).toString('hex')}`;
      const encryptedSecret = encryptWebhookSecret(
        plaintextSecret,
        deps.webhookSecretKey,
        ctx.tenantId,
        endpointId,
      );

      const [endpoint] = await tx
        .insert(webhookEndpoints)
        .values({
          id: endpointId,
          tenantId: ctx.tenantId,
          url: body.url,
          secret: encryptedSecret,
          subscribedEvents: body.subscribedEvents,
          isActive: true,
        })
        .returning();

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'webhook.created',
        entityType: 'webhook_endpoint',
        entityId: endpoint!.id,
        beforeJson: null,
        afterJson: {
          url: endpoint!.url,
          subscribedEvents: endpoint!.subscribedEvents,
          secret: REDACTED_WEBHOOK_SECRET,
        },
      });

      return { ...endpoint!, secret: plaintextSecret };
    });

    return reply.status(201).send({ endpoint: created });
  });

  app.delete('/api/v1/webhooks/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };

    await withAuthorizedTenantTx(request, ['webhook:manage'], async (tx, ctx) => {
      const [existing] = await tx
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.id, id))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'ERR_NOT_FOUND', 'Webhook endpoint not found');
      }

      await tx.delete(webhookEndpoints).where(eq(webhookEndpoints.id, id));
      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'webhook.deleted',
        entityType: 'webhook_endpoint',
        entityId: id,
        beforeJson: { url: existing.url },
        afterJson: null,
      });
    });

    return { ok: true };
  });

  app.get('/api/v1/webhooks/deliveries', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(request, ['webhook:manage'], async (tx) => {
      const deliveries = await tx
        .select({
          id: webhookDeliveries.id,
          outboxEventId: webhookDeliveries.outboxEventId,
          endpointId: webhookDeliveries.endpointId,
          endpointUrl: webhookEndpoints.url,
          eventType: outboxEvents.eventType,
          idempotencyKey: webhookDeliveries.idempotencyKey,
          attempt: webhookDeliveries.attempt,
          httpStatus: webhookDeliveries.httpStatus,
          responseBody: webhookDeliveries.responseBody,
          errorMessage: webhookDeliveries.errorMessage,
          deliveredAt: webhookDeliveries.deliveredAt,
        })
        .from(webhookDeliveries)
        .innerJoin(webhookEndpoints, eq(webhookEndpoints.id, webhookDeliveries.endpointId))
        .innerJoin(outboxEvents, eq(outboxEvents.id, webhookDeliveries.outboxEventId))
        .orderBy(desc(webhookDeliveries.deliveredAt))
        .limit(100);

      const events = await tx
        .select()
        .from(outboxEvents)
        .orderBy(desc(outboxEvents.createdAt))
        .limit(50);

      return { deliveries, outboxEvents: events };
    });
  });
}
