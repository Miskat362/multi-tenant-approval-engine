import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      AUDIT_CHECKPOINT_KEY: 'test-audit-checkpoint-key-at-least-32-bytes',
      WEBHOOK_SECRET_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    },
  },
});
