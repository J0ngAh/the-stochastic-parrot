// The one way a tool answers. Patron-authored values live only inside `untrusted_patron_data`;
// everything outside it is server-owned. The SDK leaves `content` empty when a tool returns
// `structuredContent`, so the text fallback (the same object, same framing) is written here.
import type { CallToolResult } from '@modelcontextprotocol/server';

export type Framed = { untrusted_patron_data: Record<string, unknown> } & Record<string, unknown>;

export function ok(data: Framed): CallToolResult {
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function fail(code: string, message: string, untrusted: Record<string, unknown> = {}): CallToolResult {
  return { ...ok({ error: { code, message }, untrusted_patron_data: untrusted }), isError: true };
}
