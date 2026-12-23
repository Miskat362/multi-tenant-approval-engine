import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      WEBHOOK_SECRET_KEY: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=',
    },
  },
});
