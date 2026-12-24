export class ForgeHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'ForgeHttpError'
  }
}

export async function jsonRequest<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<T> {
  const res = await fetchImpl(url, {
    method: init.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(30_000),
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = text.slice(0, 300)
    try {
      msg = (JSON.parse(text) as { message?: string }).message ?? msg
    } catch {
      /* not JSON */
    }
    throw new ForgeHttpError(`${init.method ?? 'GET'} ${new URL(url).pathname} → ${res.status}: ${msg}`, res.status)
  }
  return (text ? JSON.parse(text) : undefined) as T
}

/**
 * Every repository of an owner, page by page until one is shorter than `size` or `maxPages` is reached.
 * The owner is taken for an organisation first, then, on a 404, for a user.
 */
export async function listOwnerRepos<T>(fetchPage: (scope: 'orgs' | 'users', page: number) => Promise<T[]>, size: number, maxPages: number): Promise<T[]> {
  const out: T[] = []
  for (let page = 1; page <= maxPages; page++) {
    let batch: T[]
    try {
      batch = await fetchPage('orgs', page)
    } catch (err) {
      if ((err as { status?: number }).status !== 404) throw err
      batch = await fetchPage('users', page)
    }
    out.push(...batch)
    if (batch.length < size) break
  }
  return out
}

export function basicAuthHeader(user: string, token: string): Record<string, string> {
  return { 'http.extraHeader': `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}` }
}
