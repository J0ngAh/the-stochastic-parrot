// Worker secrets, set with `wrangler secret put`. wrangler types sees secrets only through .dev.vars, so they are
// declared here by hand. Tests get dummies from vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    /** The HMAC key for quiz answers, version 1 (a later key would be QUIZ_KEY_2). */
    QUIZ_KEY: string;
  }
}
