import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  auditLogs,
  closeAllDbPools,
  createDbClient,
  desc,
  eq,
  organizations,
  users,
  webhookEndpoints,
  type DbClientHandle,
} from '@approval-engine/db';
import { REDACTED_WEBHOOK_SECRET } from '@approval-engine/shared';
import { decryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);
const SECRET = 'integration-test-jwt-secret-min-32-chars';
const CHECKPOINT_KEY = 'integration-audit-checkpoint-key-at-least-32-bytes';
const WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the webhook secrets suite actually runs',
  );
}

describe.skipIf(!hasDatabase)('Webhook endpoint secret encryption and redaction', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let app: FastifyInstance;
  let userId: string;
  const capturedLogs: string[] = [];

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const [user] = await migrator.db
      .insert(users)
      .values({
        email: `webhook-secret-${randomUUID().slice(0, 8)}@test.dev`,
        passwordHash: 'hash',
        fullName: 'Webhook Admin',
      })
      .returning({ id: users.id });
    userId = user!.id;

    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        capturedLogs.push(String(chunk));
        callback();
      },
    });

    app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      auditCheckpointKey: CHECKPOINT_KEY,
      webhookSecretKey: WEBHOOK_SECRET_KEY,
      loggerStream: logStream,
      db: runtime.db,
      loadTenantContextFn: async (requestUserId, tenantId) => ({
        userId: requestUserId,
        tenantId,
        roleId: randomUUID(),
        roleName: 'Org Admin',
        department: 'Executive',
        permissions: new Set(['webhook:manage']),
      }),
    });
  });

  afterAll(async () => {
    await app.close();
    await closeAllDbPools();
    await migrator.close();
    await runtime.close();
  });

  async function createTenant(name: string): Promise<string> {
    const [org] = await migrator.db
      .insert(organizations)
      .values({ name, slug: `${name.toLowerCase().replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    return org!.id;
  }

  async function tokenFor(tenantId: string): Promise<string> {
    return signAccessToken({ sub: userId, activeTenantId: tenantId }, SECRET);
  }

  it('returns plaintext once on create and never exposes plaintext or ciphertext on reads, audit, or logs', async () => {
    const tenantId = await createTenant('Webhook Secrets');
    const token = await tokenFor(tenantId);

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        url: 'https://hooks.example.com/webhook',
        subscribedEvents: ['request.approved'],
        secret: 'client-chosen-secret-value',
      },
    });

    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().endpoint as { id: string; secret: string };
    expect(created.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    expect(created.secret).not.toBe('client-chosen-secret-value');

    const [stored] = await migrator.db
      .select()
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, created.id))
      .limit(1);
    expect(stored).toBeDefined();
    expect(stored!.secret.startsWith('v1:')).toBe(true);
    expect(stored!.secret).not.toContain(created.secret);
    expect(decryptWebhookSecret(stored!.secret, WEBHOOK_SECRET_KEY, tenantId, stored!.id)).toBe(
      created.secret,
    );

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/webhooks',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.statusCode).toBe(200);
    const listed = listRes.json().endpoints as Array<{ id: string; secret: string }>;
    const listedEndpoint = listed.find((endpoint) => endpoint.id === created.id);
    expect(listedEndpoint?.secret).toBe(REDACTED_WEBHOOK_SECRET);
    expect(listRes.body).not.toContain(created.secret);
    expect(listRes.body).not.toContain(stored!.secret);

    const [audit] = await migrator.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId))
      .orderBy(desc(auditLogs.seq))
      .limit(1);
    expect(audit).toBeDefined();
    const auditJson = JSON.stringify({ before: audit!.beforeJson, after: audit!.afterJson });
    expect(auditJson).not.toContain(created.secret);
    expect(auditJson).not.toContain(stored!.secret);
    expect(auditJson).toContain(REDACTED_WEBHOOK_SECRET);

    const logsText = capturedLogs.join('');
    expect(logsText.length).toBeGreaterThan(0);
    expect(logsText).not.toContain(created.secret);
    expect(logsText).not.toContain(stored!.secret);
  });
});
