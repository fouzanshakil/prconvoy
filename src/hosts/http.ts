import type { HostKind } from '../core/hosts';

/** An error whose message is written for the person, never containing a token. */
export class HostError extends Error {
  constructor(message: string, readonly status: number, readonly helpUrl?: string) { super(message); this.name = 'HostError'; }
}

export interface ClientOptions { baseUrl?: string; log?: (line: string) => void; onPartial?: (message: string) => void; fetch?: typeof fetch; timeoutMs?: number }

/** What the rest of PRConvoy may know about a signed-in connection. The token itself stays inside. */
export interface Client {
  readonly kind: HostKind;
  readonly login: string;
  /** The address that https pushes go to. */
  readonly web: string;
  /** Settings that let one git push act as this account. */
  gitEnv(): Record<string, string>;
}

/** They travel in the environment, so they never show in a command line, and git sends them only to `web`. */
export function gitAuth(web: string, user: string | undefined, token: string): Record<string, string> {
  const n = Number(process.env.GIT_CONFIG_COUNT) || 0;
  return {
    GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: `http.${web}/.extraHeader`,
    [`GIT_CONFIG_VALUE_${n}`]: user === undefined ? `Authorization: Bearer ${token}` : `Authorization: Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`,
  };
}

export interface RestSetup { kind: HostKind; name: string; web: string; api: string; authorization: string; /** The user name git sends next to the token. Left out where git takes the token alone. */ gitUser?: string; token: string; /** The host's own id for this person, where calls need it. */ me?: string; explain: (status: number, method: string, json: any, name: string) => string }

/** A plain REST connection, for every host but GitHub. The token goes only to `api`, and to `web` for a push. */
export class RestClient implements Client {
  readonly #setup: RestSetup;
  readonly kind: HostKind;
  readonly web: string;
  readonly me?: string;
  /** Answers worth keeping for a few minutes, to stay well under the host's limits. */
  readonly kept = new Map<string, { until: number; value: unknown }>();
  constructor(setup: RestSetup, readonly login: string, private readonly opts: ClientOptions = {}) { this.#setup = setup; this.kind = setup.kind; this.web = setup.web; this.me = setup.me; }

  gitEnv(): Record<string, string> { return gitAuth(this.web, this.#setup.gitUser, this.#setup.token); }

  async json<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const text = await (await this.send(method, path, body)).text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
  get<T = any>(path: string): Promise<T> { return this.json<T>('GET', path); }
  async bytes(path: string): Promise<Uint8Array> { return new Uint8Array(await (await this.send('GET', path)).arrayBuffer()); }
  async text(path: string): Promise<string> { return (await this.send('GET', path)).text(); }

  /** For the few things a host offers only through GraphQL, whose address sits next to the REST one. */
  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const r = await this.json<{ data?: T; errors?: { message: string }[] }>('POST', '/graphql', { query, variables });
    if (!r?.data || r.errors?.length) throw new HostError((r?.errors ?? []).map((e) => e.message).join(' ') || `${this.#setup.name} did not answer as expected.`, 200);
    return r.data;
  }

  /** `path` may also be a full address that the host itself sent, as long as it is still on the same API. */
  async send(method: string, path: string, body?: unknown): Promise<Response> {
    const { api, name, authorization, explain } = this.#setup;
    // GitLab's GraphQL lives at /api/graphql, one level above /api/v4.
    const url = path === '/graphql' ? `${api.replace(/\/[^/]+$/, '')}/graphql` : path.startsWith('/') ? api + path : path;
    if (path !== '/graphql' && !url.startsWith(`${api}/`)) throw new HostError(`${name} sent an unexpected address.`, 0);
    const shown = path === '/graphql' ? path : url.slice(api.length).split('?')[0];
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(url, {
        method, headers: { authorization, 'user-agent': 'PRConvoy', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      });
    } catch (e) {
      this.opts.log?.(`${this.login} on ${name} ${method} ${shown} failed: no answer`);
      throw new HostError((e as Error).name === 'TimeoutError' ? `${name} took too long to answer.` : `${name} could not be reached. Check your connection.`, 0);
    }
    this.opts.log?.(`${this.login} on ${name} ${method} ${shown} ${res.status}`);
    // Azure DevOps answers a bad token with its sign-in page rather than an error.
    if (res.status === 203 || (res.redirected && /^text\/html/i.test(res.headers.get('content-type') ?? ''))) throw new HostError(explain(401, method, {}, name), 401);
    if (res.ok) return res;
    if (res.status === 429) throw new HostError(`${name}'s limit for this account is used up for now. Try again in a few minutes.`, 429);
    throw new HostError(explain(res.status, method, await res.json().catch(() => ({})), name), res.status);
  }
}

export async function inTurns<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/** The answer, or `other` when the account can't see the thing or it doesn't exist. Any other failure still fails. */
export async function ifSeen<T, O>(answer: Promise<T>, other: O): Promise<T | O> {
  try { return await answer; } catch (e) { if (e instanceof HostError && (e.status === 404 || e.status === 403)) return other; throw e; }
}
