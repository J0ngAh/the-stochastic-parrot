import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // QUIZ_KEY: a dummy for tests; production's is a Worker secret.
        bindings: { TEST_MIGRATIONS: await readD1Migrations('migrations'), QUIZ_KEY: 'test-quiz-key-v1' },
        // Tests only: a database that migration tests build from an older schema.
        d1Databases: { SCRATCH_DB: 'scratch' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/apply-migrations.ts'] },
}));
