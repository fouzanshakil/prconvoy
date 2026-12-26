import { type Client, type ClientOptions, gitAuth, HostError } from '../hosts/http';

export class GitHubError extends HostError {}

/** GitHub gave up on a query because it asked for too much at once. Asking for less works. */
export class TooMuchError extends GitHubError {
  constructor() { super('GitHub found this request too large.', 200); }
}

/** Where a GitHub server answers. Companies on ghe.com have their API on its own address, and GitHub Enterprise Server has it in a folder. */
function apiOf(web: string): { rest: string; graphql: string } {
  const host = new URL(web).hostname;
  if (host === 'github.com' || host.endsWith('.ghe.com')) return { rest: `https://api.${host}`, graphql: `https://api.${host}/graphql` };
  return { rest: `${web}/api/v3`, graphql: `${web}/api/graphql` };
}

/** Talks to GitHub as one account. The token stays inside and goes only to that server. */
export class GitHubClient implements Client {
  readonly kind = 'github' as const;
  readonly #token: string;
  private readonly api: { rest: string; graphql: string };
  constructor(token: string, readonly login: string, private readonly opts: ClientOptions = {}, readonly web = 'https://github.com') {
    this.#token = token;
    this.api = opts.baseUrl ? { rest: opts.baseUrl, graphql: `${opts.baseUrl}/graphql` } : apiOf(web);
  }

  get host(): string { return new URL(this.web).hostname; }
  gitEnv(): Record<string, string> { return gitAuth(this.web, 'x-access-token', this.#token); }

  async rest<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.send(method, path, body);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  /** The bytes of a file at a commit. */
  async raw(path: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.send('GET', path, undefined, 'application/vnd.github.raw+json')).arrayBuffer());
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await this.send('POST', '/graphql', { query, variables });
    const json = await res.json() as { data?: T; errors?: { message: string; type?: string }[] };
    if (json.errors?.length) {
      const text = [...new Set(json.errors.map((e) => e.message))].join(' ');
      if (/resource limits/i.test(text)) throw new TooMuchError();
      if (!json.data) throw new GitHubError(explain(403, text, res.headers), 403, ssoUrl(res.headers));
      this.opts.onPartial?.(explain(200, text, res.headers));
    } else if (/partial-results/.test(res.headers.get('x-github-sso') ?? '')) {
      this.opts.onPartial?.(`Some pull requests are hidden from ${this.login} until you authorise the sign-in for a company that uses single sign-on.`);
    }
    return json.data!;
  }

  private async send(method: string, path: string, body?: unknown, accept = 'application/vnd.github+json'): Promise<Response> {
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(path === '/graphql' ? this.api.graphql : this.api.rest + path, {
        method,
        headers: { authorization: `Bearer ${this.#token}`, accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'PRConvoy', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 30_000),
      });
    } catch (e) {
      this.opts.log?.(`${this.login} ${method} ${path.split('?')[0]} failed: no answer`);
      throw new GitHubError((e as Error).name === 'TimeoutError' ? 'GitHub took too long to answer.' : 'GitHub could not be reached. Check your connection.', 0);
    }
    this.opts.log?.(`${this.login} ${method} ${path.split('?')[0]} ${res.status}`);
    if (res.ok) return res;
    const json = await res.json().catch(() => ({})) as { message?: string; errors?: ({ message?: string } | string)[] };
    const detail = (json.errors ?? []).map((e) => (typeof e === 'string' ? e : e.message)).filter(Boolean).join(' ');
    throw new GitHubError(explain(res.status, [json.message, detail].filter(Boolean).join(': '), res.headers), res.status, ssoUrl(res.headers));
  }
}

function ssoUrl(h: Headers): string | undefined {
  const url = /url=(https:\/\/github\.com\/[^\s;,]+)/.exec(h.get('x-github-sso') ?? '')?.[1];
  return url;
}

/** Turns GitHub's answer into something a person can act on. */
export function explain(status: number, message: string, h: Headers): string {
  if (ssoUrl(h) || /SAML/i.test(message)) return 'This company uses single sign-on, so the sign-in must be authorised for it first.';
  const org = /the [`'"]?([\w.-]+)[`'"]? organization has enabled OAuth App access restrictions/i.exec(message)?.[1];
  if (org) return `The company ${org} must approve this sign-in before PRConvoy can use its repos. An owner of ${org} can do that in its GitHub settings, or you can add an access token instead.`;
  if (h.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(message)) {
    const at = Number(h.get('x-ratelimit-reset'));
    return `GitHub's hourly limit for this account is used up.${at ? ` It resets at ${new Date(at * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : ''}`;
  }
  if (status === 401) return 'GitHub no longer accepts this sign-in. Sign in to the account again.';
  if (status === 404) return 'This account can\'t see that repo or pull request.';
  return message || `GitHub answered with error ${status}.`;
}
