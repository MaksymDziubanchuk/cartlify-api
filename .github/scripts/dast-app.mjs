// Starts the built server (dist/index.js) for the passive scan of CI — DAST, on the docker test
// database (npm run db:test:up) and its redis. Every key of .env.example starts empty, so no .env
// can reach it; the values the server requires are the synthetic ones of the tests
// (tests/setup/isolateEnv.ts): no secret, no account of a real service. Usage:
//   node .github/scripts/dast-app.mjs <port>
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const port = process.argv[2] ?? '4000';
const keys = [...readFileSync('.env.example', 'utf8').matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(
  (match) => match[1],
);
const secret = (sentence) => Buffer.from(sentence).toString('base64url');

const env = {
  ...process.env,
  ...Object.fromEntries(keys.map((key) => [key, ''])),
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: port,
  API_ORIGIN: `http://localhost:${port}`,
  WEB_ORIGIN: 'https://shop.example.com',
  // the roles and the throwaway passwords of the test container (db/tools/test_db_build.mjs)
  DATABASE_URL:
    'postgresql://cartlify_app:cartlify_app@127.0.0.1:54329/cartlify_test?schema=cartlify',
  REDIS_URL: 'redis://127.0.0.1:63799',
  JWT_ACCESS_SECRET: 'dast-access-secret',
  JWT_REFRESH_SECRET: 'dast-refresh-secret',
  // a key of the right form that Stripe does not know, the one of the tests
  STRIPE_SECRET_KEY: 'sk_test_placeholder', // gitleaks:allow
  STRIPE_WEBHOOK_SECRET: 'whsec_placeholder',
  WITHDRAWAL_CODE_SECRET: 'dast-withdrawal-code-secret-of-the-passive-scan',
  TWO_FACTOR_SECRET_KEY: secret('cartlify-dast-two-factor-secret-key-32by'),
  CLOUDINARY_CLOUD_NAME: 'test-cloud',
  CLOUDINARY_API_KEY: 'test-api-key',
  CLOUDINARY_API_SECRET: 'test-api-secret',
  SENDGRID_NEWSLETTER_API_KEY: 'SG.cartlify-dast-newsletter-mock',
  NEWSLETTER_EMAIL_FROM: 'news@shop.example.com',
  NEWSLETTER_BLOCK_SECRET: secret('cartlify-dast-newsletter-block-secret'),
  NEWSLETTER_LINK_SECRET: secret('cartlify-dast-newsletter-link-secret'),
  NEWSLETTER_DAILY_LIMIT: '100',
  // the dummy secret Cloudflare publishes for Turnstile: always passes
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
};

const server = spawn(process.execPath, ['dist/index.js'], { env, stdio: 'inherit' });
server.on('exit', (code) => process.exit(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.kill(signal));
