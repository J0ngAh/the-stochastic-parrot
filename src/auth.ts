export type Patron = {
  id: string;
  handle: string;
  credential_version: number;
  status: 'active' | 'suspended';
  token_balance: number;
};

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Bearer key -> patron row, by digest. The key is never logged or stored.
export async function authenticate(request: Request, db: D1Database): Promise<Patron | null> {
  const match = /^Bearer ([A-Za-z0-9_-]{16,128})$/i.exec(request.headers.get('Authorization') ?? '');
  if (!match) return null;
  return db
    .prepare('SELECT id, handle, credential_version, status, token_balance FROM patrons WHERE key_digest = ?')
    .bind(await sha256Hex(match[1]))
    .first<Patron>();
}
