import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      AUDIT_CHECKPOINT_KEY: 'test-audit-checkpoint-key-at-least-32-bytes',
      WEBHOOK_SECRET_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
      JWT_ISSUER: 'aegisflow-api',
      JWT_AUDIENCE: 'aegisflow-web',
      JWT_EXPIRES_IN: '8h',
      WEB_ORIGIN: 'http://localhost:3000',
      COOKIE_SAMESITE: 'lax',
      COOKIE_SECURE: 'false',
      TRUST_PROXY: 'false',
      AUTH_IP_RATE_LIMIT_MAX: '30',
    },
  },
});
