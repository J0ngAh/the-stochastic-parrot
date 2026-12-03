// Worker secrets, set with `wrangler secret put`. wrangler types sees secrets only through .dev.vars, so they are
// declared here by hand, on both Env types (env from cloudflare:workers, and the handlers' env). Tests get
// dummies from vitest.config.ts. QUIZ_KEY: the HMAC key for quiz answers, version 1 (a later key: QUIZ_KEY_2).
interface Env {
  QUIZ_KEY: string;
}
declare namespace Cloudflare {
  interface Env {
    QUIZ_KEY: string;
  }
}
