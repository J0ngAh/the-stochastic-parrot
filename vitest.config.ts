import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // Dummies for tests: GITHUB_READ_TOKEN (the GitHub fetch is stubbed), QUIZ_KEY and TURNSTILE_SECRET (siteverify
        // is faked; not the always-pass test secret, so the action and hostname checks run); production's are Worker secrets.
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations('migrations'),
          GITHUB_READ_TOKEN: 'test-github-token',
          QUIZ_KEY: 'test-quiz-key-v1',
          TURNSTILE_SECRET: 'test-turnstile-secret',
          // Cloudflare's always-pass test site key, not the production widget's.
          TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        },
        // Tests only: a database that migration tests build from an older schema.
        d1Databases: { SCRATCH_DB: 'scratch' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/apply-migrations.ts'] },
}));
