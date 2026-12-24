import { closeAllDbPools } from '@approval-engine/db';
import { buildApp } from './app';
import { loadEnv } from './env';

async function start(): Promise<void> {
  const env = loadEnv();
  const app = await buildApp({
    jwtSecret: env.jwtSecret,
    jwtIssuer: env.jwtIssuer,
    jwtAudience: env.jwtAudience,
    jwtExpiresIn: env.jwtExpiresIn,
    webhookSecretKey: env.webhookSecretKey,
    webOrigin: env.webOrigin,
    cookieSameSite: env.cookieSameSite,
    cookieSecure: env.cookieSecure,
    trustProxy: env.trustProxy,
    authIpRateLimitMax: env.authIpRateLimitMax,
  });

  const shutdown = async (): Promise<void> => {
    await app.close();
    await closeAllDbPools();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ port: env.port, host: env.host });
}

start().catch((err) => {
  console.error('Failed to start API server:', err);
  process.exit(1);
});
