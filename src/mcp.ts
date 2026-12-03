import { createMcpHandler } from '@modelcontextprotocol/server';
import { forbidden, type gate, unauthorized } from './auth';
import { buildServer, GUEST_TOOLS, PATRON_TOOLS, type ToolCtx } from './tools';

// Handlers are built once per isolate; the SDK calls the factory once per HTTP request (stateless), and
// the factory reads the context the router put in authInfo.extra.
const onerror = (error: Error) => console.error('mcp', error.name, error.message);
const mcp = createMcpHandler((ctx) => buildServer(ctx.authInfo?.extra as ToolCtx, PATRON_TOOLS), { onerror });
export const guestMcp = createMcpHandler((ctx) => buildServer(ctx.authInfo?.extra as ToolCtx, GUEST_TOOLS), {
  onerror,
});

export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource/mcp`;

/** /mcp after the gate, whichever credential got the request there (a raw pub key or an OAuth grant). */
export function servePatron(
  request: Request,
  gated: Awaited<ReturnType<typeof gate>>,
  ctx: Omit<ToolCtx, 'patron'>,
): Promise<Response> | Response {
  if ('status' in gated) {
    return gated.status === 403 ? forbidden(gated.error) : unauthorized(gated.error, true, resourceMetadataUrl(ctx.origin));
  }
  const extra: ToolCtx = { ...ctx, patron: gated.patron };
  return mcp.fetch(request, { authInfo: { token: '', clientId: gated.patron.id, scopes: [], extra } });
}
