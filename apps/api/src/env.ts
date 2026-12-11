export interface ApiEnv {
  port: number;
  host: string;
  jwtSecret: string;
  corsOrigin: string;
  isProduction: boolean;
}

export function loadEnv(): ApiEnv {
  const isProduction = process.env.NODE_ENV === 'production';
  const jwtSecret =
    process.env.JWT_SECRET ?? (isProduction ? '' : 'dev-only-change-this-32-char-secret-key');

  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters long');
  }

  return {
    port: Number(process.env.API_PORT ?? '4000'),
    host: process.env.API_HOST ?? '0.0.0.0',
    jwtSecret,
    corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:3000',
    isProduction,
  };
}
