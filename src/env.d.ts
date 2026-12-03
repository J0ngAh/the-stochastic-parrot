// Worker secrets (`wrangler secret put`). `wrangler types` only sees a secret through .dev.vars, so they are
// declared here; tests get dummies from the bindings in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    /** Fine-grained, read-only (pull requests) on this repo: the ship check. */
    GITHUB_READ_TOKEN: string;
  }
}
interface Env {
  GITHUB_READ_TOKEN: string;
}
