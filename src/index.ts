import { createMcpHandler } from '@modelcontextprotocol/server';
import { authenticate, type Patron } from './auth';
import { buildServer } from './tools';

// The handler is built once per isolate; the SDK calls the factory once per HTTP request (stateless),
// and the factory reads the patron the router authenticated.
const mcp = createMcpHandler((ctx) => buildServer(ctx.authInfo?.extra?.patron as Patron), {
  onerror: (error) => console.error('mcp', error.name, error.message),
});

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/mcp') {
      const patron = await authenticate(request, env.DB);
      if (!patron) {
        return Response.json(
          { error: 'A pub key is needed: send it as "Authorization: Bearer <key>".' },
          { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="parrot"' } },
        );
      }
      // Suspension blocks everything; a 403 (no challenge) so clients don't loop into re-auth.
      if (patron.status !== 'active') {
        return Response.json({ error: 'Tiny folds his arms. You are suspended by the landlord.' }, { status: 403 });
      }
      return mcp.fetch(request, { authInfo: { token: '', clientId: patron.id, scopes: [], extra: { patron } } });
    }
    if (pathname === '/') return new Response('The Stochastic Parrot opens soon.\n');
    return new Response('Not found\n', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
