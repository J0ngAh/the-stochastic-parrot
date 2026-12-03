import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        // GITHUB_READ_TOKEN: a dummy; tests stub the GitHub fetch and never call GitHub.
        bindings: { TEST_MIGRATIONS: await readD1Migrations('migrations'), GITHUB_READ_TOKEN: 'test-github-token' },
        // Tests only: a database that migration tests build from an older schema.
        d1Databases: { SCRATCH_DB: 'scratch' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/apply-migrations.ts'] },
}));
