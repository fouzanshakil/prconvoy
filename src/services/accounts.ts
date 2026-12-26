import * as vscode from 'vscode';
import { GITHUB, type HostKind, hostName, kindOf, learnServer, serverOf } from '../core/hosts';
import type { Account } from '../core/types';
import { GitHubClient } from '../github/client';
import type { Client, ClientOptions } from '../hosts';
import { azureClient, whoami as azureUser } from '../hosts/azure';
import { bitbucketClient, whoami as bitbucketUser } from '../hosts/bitbucket';
import { bitbucketServerClient, whoami as bitbucketServerUser } from '../hosts/bitbucketServer';
import { giteaClient, whoami as giteaUser } from '../hosts/gitea';
import { gitlabClient, whoami as gitlabUser } from '../hosts/gitlab';

const SCOPES = ['repo'];
const WEB = `https://${GITHUB}`;
/** GitHub tokens by login. Kept apart because versions before 0.3 stored them this way. */
const TOKENS = 'prconvoy.tokens';
const HOST_TOKENS = 'prconvoy.hostTokens';

/**
 * A token for any host but github.com. `web` is the server's address, `email` is what Bitbucket Cloud signs in with, and
 * `org` is the Azure DevOps organization. Version 0.3 knew only GitLab and Bitbucket Cloud and kept no `kind`.
 */
interface HostToken { id: string; host: string; web: string; login: string; token: string; kind?: HostKind; email?: string; org?: string }
export type NewToken = Omit<HostToken, 'id' | 'login'>;

/** `id` is known even when the account can't be used right now, so that its pull requests still count as the person's own. */
export interface AccountEntry { host: string; web: string; id?: string; label: string; account?: Account; problem?: string; editorAccount?: vscode.AuthenticationSessionAccountInformation }

/** Every account PRConvoy can act as: the editor's own GitHub sign-ins, plus any added with a token. */
export class Accounts implements vscode.Disposable {
  private entries: AccountEntry[] = [];
  private clients = new Map<string, Client>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly sub: vscode.Disposable;
  private loading?: Promise<void>;

  constructor(private readonly secrets: vscode.SecretStorage, private readonly opts: ClientOptions) {
    this.sub = vscode.authentication.onDidChangeSessions((e) => { if (e.provider.id === 'github') void this.load(); });
  }
  dispose(): void { this.sub.dispose(); this.changed.dispose(); }

  list(): readonly AccountEntry[] { return this.entries; }
  usable(host?: string): Account[] { return this.entries.flatMap((e) => (e.account && (!host || e.host === host) ? e.account : [])); }
  byId(id: string | undefined): Account | undefined { return this.usable().find((a) => a.id === id); }
  /** Everything that names one of this person's accounts, including accounts PRConvoy may not use. */
  own(): Set<string> { return new Set(this.entries.flatMap((e) => [`${e.host}:${e.account?.login ?? e.label}`, ...(e.account ? [e.account.id] : e.id ? [e.id] : [])]).map((x) => x.toLowerCase())); }
  webOf(host: string): string { return serverOf(host)?.web ?? `https://${host}`; }
  /** Learns which servers of their own the person has accounts on, so that repos there are recognised. Makes no connection. */
  async learnServers(): Promise<void> { for (const t of await this.hostTokens()) learnServer(t.host, t.kind ?? kindOf(t.host), t.web); }

  client = async (account: Account): Promise<Client> => {
    const c = this.clients.get(account.id);
    if (!c) throw new Error(`${account.login} is no longer signed in.`);
    return c;
  };

  /** Reads the accounts again. Never opens a sign-in window. */
  load(): Promise<void> {
    this.loading = (this.loading ?? Promise.resolve()).then(() => this.read()).catch((e) => this.opts.log?.(`Reading accounts failed: ${(e as Error).message}`));
    return this.loading;
  }

  private async read(): Promise<void> {
    await this.learnServers();
    const editor = await Promise.resolve(vscode.authentication.getAccounts('github')).catch(() => []);
    const clients = new Map<string, Client>();
    const fromEditor = Promise.all(editor.map(async (a): Promise<AccountEntry> => {
      const entry: AccountEntry = { host: GITHUB, web: WEB, id: `${GITHUB}:${a.id}`, label: a.label, editorAccount: a };
      try {
        const s = await vscode.authentication.getSession('github', SCOPES, { account: a, silent: true });
        if (!s) return entry;
        const { account, client } = await this.identify(s.accessToken, 'editor');
        // An editor that ignores the account it was asked for must never lead to acting as the wrong one.
        if (account.login.toLowerCase() !== a.label.toLowerCase() && account.id !== `${GITHUB}:${a.id}`) return { ...entry, problem: `This editor returned ${account.login} instead. Add this account with an access token.` };
        clients.set(account.id, client);
        return { ...entry, account };
      } catch (e) { return { ...entry, problem: (e as Error).message }; }
    }));
    const added = async (at: Pick<AccountEntry, 'host' | 'web' | 'id'>, login: string, identify: () => Promise<{ account: Account; client: Client }>): Promise<AccountEntry | undefined> => {
      try {
        const { account, client } = await identify();
        if (clients.has(account.id)) return undefined;
        clients.set(account.id, client);
        return { ...at, label: account.login, account };
      } catch (e) { return { ...at, label: login, problem: (e as Error).message }; }
    };
    const others = this.hostTokens().then((list) => Promise.all(list.map((t) => added({ host: t.host, web: t.web, id: t.id }, t.login, () => this.identifyOn(t)))));
    const signedIn = await fromEditor;
    const fromTokens = await Promise.all(Object.entries(await this.tokens()).map(([login, token]) => added({ host: GITHUB, web: WEB }, login, () => this.identify(token, 'token'))));
    // An account that has both a sign-in and a token shows once.
    const byName = new Map<string, AccountEntry>();
    for (const e of [...signedIn, ...fromTokens, ...await others]) {
      if (!e) continue;
      const k = `${e.host}:${e.label}`.toLowerCase();
      if (!byName.get(k)?.account) byName.set(k, e);
    }
    this.clients = clients;
    this.entries = [...byName.values()].sort((a, b) => Number(b.host === GITHUB) - Number(a.host === GITHUB) || a.host.localeCompare(b.host) || a.label.localeCompare(b.label));
    this.changed.fire();
  }

  private async identify(token: string, source: Account['source']): Promise<{ account: Account; client: Client }> {
    const user = await new GitHubClient(token, 'sign-in', this.opts).rest<{ id: number; login: string }>('GET', '/user');
    return { account: { id: `${GITHUB}:${user.id}`, host: GITHUB, login: user.login, source }, client: new GitHubClient(token, user.login, this.opts) };
  }
  private async identifyOn(t: NewToken): Promise<{ account: Account; client: Client }> {
    const opts: ClientOptions = { log: this.opts.log, onPartial: this.opts.onPartial }, { host, web, token } = t;
    const kind = t.kind ?? kindOf(host);
    const as = (u: { id: string; login: string }, client: Client) => ({ account: { id: `${host}:${u.id}`, host, login: u.login, source: 'token' as const }, client });
    if (kind === 'bitbucket') { const email = t.email ?? '', u = await bitbucketUser(email, token, opts); return as(u, bitbucketClient(email, token, u.login, opts)); }
    if (kind === 'azure') { const org = t.org ?? '', u = await azureUser(token, org, opts); return as(u, azureClient(token, org, u.login, opts, u.id.slice(u.id.indexOf(':') + 1))); }
    if (kind === 'github') {
      const u = await new GitHubClient(token, 'sign-in', opts, web).rest<{ id: number; login: string }>('GET', '/user');
      if (!u?.id || !u.login) throw new Error(`${hostName(host)} doesn't answer like a GitHub server.`);
      return as({ id: String(u.id), login: u.login }, new GitHubClient(token, u.login, opts, web));
    }
    const [user, connect] = kind === 'gitea' ? [giteaUser, giteaClient] : kind === 'bitbucket-server' ? [bitbucketServerUser, bitbucketServerClient] : [gitlabUser, gitlabClient];
    const u = await user(token, web, opts);
    return as(u, connect(token, web, u.login, opts));
  }

  /** Opens the editor's account picker, which also offers signing in to another account. */
  async signIn(): Promise<void> {
    await vscode.authentication.getSession('github', SCOPES, { clearSessionPreference: true, createIfNone: true });
    await this.load();
  }
  async allow(account: vscode.AuthenticationSessionAccountInformation): Promise<void> {
    await vscode.authentication.getSession('github', SCOPES, { account, createIfNone: true });
    await this.load();
  }

  async addToken(token: string): Promise<Account> {
    const { account } = await this.identify(token, 'token');
    await this.secrets.store(TOKENS, JSON.stringify({ ...await this.tokens(), [account.login]: token }));
    await this.load();
    return account;
  }
  /** Adds an account on any other host, once its host has said whose token it is. */
  async addHostToken(t: NewToken): Promise<Account> {
    learnServer(t.host, t.kind ?? kindOf(t.host), t.web);
    const { account } = await this.identifyOn(t);
    const rest = (await this.hostTokens()).filter((x) => x.host !== t.host || x.login !== account.login);
    await this.secrets.store(HOST_TOKENS, JSON.stringify([...rest, { ...t, id: account.id, login: account.login }]));
    await this.load();
    return account;
  }
  async removeToken(host: string, login: string): Promise<void> {
    if (host === GITHUB) {
      const { [login]: _gone, ...rest } = await this.tokens();
      await this.secrets.store(TOKENS, JSON.stringify(rest));
    } else await this.secrets.store(HOST_TOKENS, JSON.stringify((await this.hostTokens()).filter((x) => x.host !== host || x.login !== login)));
    await this.load();
  }
  private async tokens(): Promise<Record<string, string>> {
    try { return JSON.parse(await this.secrets.get(TOKENS) ?? '{}'); } catch { return {}; }
  }
  private async hostTokens(): Promise<HostToken[]> {
    try { return JSON.parse(await this.secrets.get(HOST_TOKENS) ?? '[]'); } catch { return []; }
  }
}
