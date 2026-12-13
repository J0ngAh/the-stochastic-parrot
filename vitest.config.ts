import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // Workers AI has no local simulator: with remote bindings on, the pool would open a session to the account
      // (and fail without credentials in CI). Tests inject a fake speak and never reach env.AI.
      remoteBindings: false,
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
          // Replies off unless a test switches them on with a fake speak: never the real model.
          REPLY_MODEL: '',
          // The door on invites, as most join tests expect; the open-door tests switch it on.
          OPEN_JOINS_A_DAY: '',
        },
        // Tests only: a database that migration tests build from an older schema.
        d1Databases: { SCRATCH_DB: 'scratch' },
      },
    }),
  ],
  test: { include: ['test/**/*.test.ts'], setupFiles: ['./test/apply-migrations.ts'] },
}));
