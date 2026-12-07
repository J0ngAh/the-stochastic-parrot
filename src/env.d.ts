// Worker secrets, set with `wrangler secret put`. wrangler types sees secrets only through .dev.vars, so they are
// declared here by hand, on both Env types (env from cloudflare:workers, and the handlers' env). Tests get
// dummies from vitest.config.ts.
interface Env {
  /** Fine-grained, read-only (pull requests) on this repo: the ship check. */
  GITHUB_READ_TOKEN: string;
  /** The HMAC key for quiz answers, version 1 (a later key: QUIZ_KEY_2). */
  QUIZ_KEY: string;
  /** Turnstile's secret for the /wall form's widget. Unset: the form is disabled and drafts answer 503. */
  TURNSTILE_SECRET?: string;
  /** A cap on Temperature's clock-driven sampling value (only hers; the other regulars sample at 0.9). */
  REPLY_TEMPERATURE_CAP?: string;
}
declare namespace Cloudflare {
  interface Env {
    GITHUB_READ_TOKEN: string;
    QUIZ_KEY: string;
    TURNSTILE_SECRET?: string;
    REPLY_TEMPERATURE_CAP?: string;
  }
}
