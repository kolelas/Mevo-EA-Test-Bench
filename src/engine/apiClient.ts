/**
 * In-memory authenticated API client for local-first & protected remote API calls.
 * Never persists bearer tokens to localStorage or sessionStorage.
 */

let inMemorySessionToken: string | null = null;
let pendingTokenPromise: Promise<string | null> | null = null;

export function clearSessionToken(): void {
  inMemorySessionToken = null;
}

export function setInMemorySessionToken(token: string | null): void {
  inMemorySessionToken = token;
}

export async function ensureSessionToken(): Promise<string | null> {
  if (inMemorySessionToken) return inMemorySessionToken;
  if (pendingTokenPromise) return pendingTokenPromise;

  pendingTokenPromise = (async () => {
    try {
      const resp = await fetch('/api/auth/session', {
        method: 'GET',
        headers: {
          'X-Requested-With': 'MEVO-Quant-Lab',
        },
        credentials: 'same-origin',
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { token?: string };
      if (typeof data.token === 'string' && data.token.length >= 16) {
        inMemorySessionToken = data.token;
        return inMemorySessionToken;
      }
      return null;
    } catch {
      return null;
    } finally {
      pendingTokenPromise = null;
    }
  })();

  return pendingTokenPromise;
}

export async function apiFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const token = await ensureSessionToken();
  const buildHeaders = (bearer: string | null): Headers => {
    const h = new Headers(init.headers || {});
    h.set('X-Requested-With', 'MEVO-Quant-Lab');
    if (bearer && !h.has('Authorization')) {
      h.set('Authorization', `Bearer ${bearer}`);
    }
    return h;
  };

  let resp = await fetch(input, {
    ...init,
    credentials: 'same-origin',
    headers: buildHeaders(token),
  });

  if (resp.status === 401) {
    // Ephemeral server token may have rotated after restart; refresh once in memory
    inMemorySessionToken = null;
    const freshToken = await ensureSessionToken();
    if (freshToken) {
      resp = await fetch(input, {
        ...init,
        credentials: 'same-origin',
        headers: buildHeaders(freshToken),
      });
    }
  }

  return resp;
}
