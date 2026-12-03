import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // Dummies for tests: GITHUB_READ_TOKEN (the GitHub fetch is stubbed) and QUIZ_KEY; production's are Worker secrets.
        bindings: { TEST_MIGRATIONS: await readD1Migrations('migrations'), GITHUB_READ_TOKEN: 'test-github-token', QUIZ_KEY: 'test-quiz-key-v1' },
        // Tests only: a database that migration tests build from an older schema.
        d1Databases: { SCRATCH_DB: 'scratch' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/apply-migrations.ts'] },
}));
