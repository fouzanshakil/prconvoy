import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AZURE, BITBUCKET, CODEBERG, GITEA, GITHUB, GITLAB, type HostKind, hostName, isExperimental, isPublic, kindOf, labelOf, prLabel, who } from './core/hosts';
import { branchesLabel, METHOD_LABEL, withoutEmails } from './core/words';
import { findRepoRoots, forgetSshHosts, readRepo, remoteBranches } from './core/git';
import { suggestText } from './core/compose';
import { projectOf } from './core/projects';
import { branchNameProblem, commitFiles, commitsSince, pushBranch, readWork, startBranch } from './core/work';
import { approveBlocker, buildQueue, mergeBlocker, type Sighting, wrote } from './core/queue';
import { type Reach, suggestAccount } from './core/suggest';
import { type Account, fullName, type LocalRepo, type MergeMethod, pathKey, type PullRequest, type QueueItem, repoKey, type View } from './core/types';
import { addComment, type ChangedFile, createPull, type Details, findPullRequests, readCommit, readDetails, readPullRequest, readRemoteState, repoAccess, submitReview, type Verdict, HostError } from './hosts';
import { Accounts, type AccountEntry } from './services/accounts';
import { fileUri, HostFiles, SCHEME } from './services/files';
import { Memory } from './services/memory';
import { type MergeStep, mergeInOrder } from './services/merger';
import { linkAll, openAll, type OpenedPull, type OpenRequest, readyBranches, type ReadyBranch, suggestFor } from './services/opener';
import { AccountTree, OTHER, QueueTree, type RepoEntry, RepoTree } from './views/trees';
import { openExternal, Panel } from './webview/panel';
import type { MergeFromPanel, MergeToPanel, OpenFromPanel, OpenResult, OpenToPanel, ReviewFromPanel, ReviewToPanel, WorkFromPanel, WorkToPanel } from './webview/protocol';

interface OpenSession { panel: Panel<OpenToPanel, OpenFromPanel>; ready: Map<string, ReadyBranch>; opened: OpenedPull[]; busy: boolean }
interface ReviewSession { panel: Panel<ReviewToPanel, ReviewFromPanel>; id: string; pr: PullRequest; view: View; views: View[]; details?: Details; busy: boolean; load: number }
interface WorkSession { panel: Panel<WorkToPanel, WorkFromPanel>; repo: LocalRepo; account: Account; busy: boolean; branch?: string; needsBranch: boolean; existing?: { number: number; url: string }; bases: string[]; made?: number }
interface MergeSession { panel: Panel<MergeToPanel, MergeFromPanel>; busy: boolean }

const toDiff = (f: ChangedFile) => ({ path: f.path, from: f.previousPath, status: f.status, additions: f.additions, deletions: f.deletions, binary: f.binary, tooLarge: f.tooLarge, patch: f.patch });

/** Where a new account lives: the name of the host, its address, and the service that runs there. */
interface Place { host: string; web: string; kind: HostKind }

export class App implements vscode.Disposable {
  readonly accounts: Accounts;
  readonly memory: Memory;
  readonly log = vscode.window.createOutputChannel('PRConvoy');
  repos: LocalRepo[] = [];
  queue: QueueItem[] = [];
  readyCount = 0;
  /** Replaced in tests, where nobody can press a button in a dialog. */
  confirm = async (message: string, detail: string, action: string): Promise<boolean> => (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;

  private readonly subs: vscode.Disposable[] = [];
  private readonly queueTree = new QueueTree(() => this.queue, () => (this.setting('groupByProject', false) ? (i) => this.projectFor(i) : undefined));
  private readonly repoTree = new RepoTree(() => this.repoEntries());
  private readonly accountTree = new AccountTree(() => this.accounts.list());
  private readonly queueView: vscode.TreeView<unknown>;
  private readonly status = vscode.window.createStatusBarItem('prconvoy.ready', vscode.StatusBarAlignment.Left, 0);
  private readonly picked = new Map<string, string>();
  private notices = new Set<string>();
  private running?: Promise<void>;
  private again = false;
  private lastRefresh = 0;
  private searchReport = '';
  private later?: NodeJS.Timeout;
  private open?: OpenSession;
  private merge?: MergeSession;
  private readonly reviews = new Map<string, ReviewSession>();
  private readonly works = new Map<string, WorkSession>();
  private windows: string[] = [];

  constructor(private readonly context: vscode.ExtensionContext, apiUrl?: string) {
    this.memory = new Memory(context.globalState);
    this.accounts = new Accounts(context.secrets, { baseUrl: apiUrl, log: (l) => this.log.appendLine(`${new Date().toISOString()} ${withoutEmails(l)}`), onPartial: (m) => this.notices.add(m) });
    this.queueView = vscode.window.createTreeView('prconvoy.queue', { treeDataProvider: this.queueTree });
    this.status.command = 'prconvoy.openPanel';
    this.subs.push(
      this.log, this.accounts, this.queueView, this.status,
      vscode.window.registerTreeDataProvider('prconvoy.repos', this.repoTree),
      vscode.window.registerTreeDataProvider('prconvoy.accounts', this.accountTree),
      vscode.workspace.registerFileSystemProvider(SCHEME, new HostFiles((id) => this.accounts.byId(id), this.accounts.client), { isReadonly: true, isCaseSensitive: true }),
      this.accounts.onDidChange(() => { this.showState(); void this.refresh(); }),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('prconvoy.groupByProject')) this.queueTree.refresh(); }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.refresh()));
    this.registerCommands();
    const timer = setInterval(() => {
      const minutes = this.setting('refreshMinutes', 5);
      if (minutes > 0 && vscode.window.state.focused && this.accounts.usable().length && Date.now() - this.lastRefresh >= minutes * 60_000) void this.refresh();
    }, 30_000);
    this.subs.push(new vscode.Disposable(() => clearInterval(timer)));
  }

  dispose(): void {
    clearTimeout(this.later);
    for (const p of [this.open?.panel, this.merge?.panel, ...[...this.reviews.values(), ...this.works.values()].map((r) => r.panel)]) p?.dispose();
    for (const s of this.subs) s.dispose();
  }

  async start(): Promise<void> {
    await this.accounts.learnServers();
    await this.findRepos();
    await this.accounts.load();
    await vscode.commands.executeCommand('setContext', 'prconvoy.ready', true);
    void this.watchPushes();
  }

  private setting<T>(name: string, fallback: T): T { return vscode.workspace.getConfiguration('prconvoy').get<T>(name, fallback); }

  private registerCommands(): void {
    const add = (name: string, fn: (...a: any[]) => unknown) => this.subs.push(vscode.commands.registerCommand(`prconvoy.${name}`, async (...a) => {
      try { return await fn(...a); } catch (e) { void vscode.window.showErrorMessage(`PRConvoy: ${(e as Error).message}`); }
    }));
    add('refresh', async () => { forgetSshHosts(); await this.accounts.load(); await this.running; });
    add('addAccount', () => this.addAccount());
    add('addToken', async () => { const host = await this.pickHost(); if (host) await this.askToken(host); });
    add('removeToken', async (e: AccountEntry) => {
      const login = e.account?.login ?? e.label;
      if (await this.confirm(`Remove the access token for ${login} on ${hostName(e.host)}?`, 'PRConvoy forgets the token on this computer. To make it stop working everywhere, delete it on the website too.', 'Remove')) await this.accounts.removeToken(e.host, login);
    });
    add('allowAccount', (e: AccountEntry) => e.editorAccount && this.accounts.allow(e.editorAccount));
    add('linkRepo', (e: RepoEntry) => this.chooseAccount(e.repo));
    add('unlinkRepo', async (e: RepoEntry) => { await this.memory.setLink(e.repo.base, undefined); await this.refresh(); });
    add('openPanel', () => this.showOpenPanel());
    const group = (on: boolean) => () => vscode.workspace.getConfiguration('prconvoy').update('groupByProject', on, vscode.ConfigurationTarget.Global);
    add('groupByProject', group(true));
    add('ungroup', group(false));
    add('createPull', (e?: RepoEntry) => this.showWork(e?.repo));
    add('mergePanel', () => this.showMergePanel());
    add('review', (e: QueueItem) => this.showReview(e));
    add('openOnGitHub', (e: QueueItem) => openExternal(e.pr.url));
    add('showLog', () => this.log.show());
  }

  // ---- Adding accounts ----

  /** The host of a new account. A server of one's own is typed in, and must use https so that the token is safe on its way. */
  private async pickHost(): Promise<Place | undefined> {
    const item = (host: string, description = host) => ({ label: hostName(host), description, host, kind: kindOf(host) });
    const own = (label: string, kind: HostKind, description = '') => ({ label, description, host: '', kind });
    const line = (label: string) => ({ label, kind: vscode.QuickPickItemKind.Separator, host: '' });
    // A separator's `kind` is the editor's own field, so ours travels under another name.
    const rows = [item(GITHUB), item(GITLAB), item(BITBUCKET, `${BITBUCKET} (Cloud)`), item(AZURE), item(CODEBERG), item(GITEA)];
    const servers = [own('GitHub Enterprise', 'github', 'your company\'s server, or a ghe.com address'), own('GitLab', 'gitlab', 'self-managed'), own('Bitbucket Data Center', 'bitbucket-server', 'self-hosted Bitbucket'), own('Gitea or Forgejo', 'gitea', 'self-hosted')];
    const show = ({ kind: service, ...r }: (typeof rows)[number]) => ({ ...r, service, description: [isExperimental(r.host, service) ? 'experimental' : '', r.description].filter(Boolean).join(' · ') });
    const pick = await vscode.window.showQuickPick([...rows.map(show), { ...line('On your own server'), service: undefined }, ...servers.map(show)], { title: 'Where is the account?', matchOnDescription: true });
    if (!pick?.service) return undefined;
    if (pick.host) return { host: pick.host, web: `https://${pick.host}`, kind: pick.service };
    const read = (text: string): URL | undefined => {
      try {
        const u = new URL(/^[a-z]+:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`);
        return u.protocol === 'https:' && u.hostname.includes('.') && !u.username && !u.search && !u.hash && !isPublic(u.hostname) ? u : undefined;
      } catch { return undefined; }
    };
    const text = await vscode.window.showInputBox({
      title: `${pick.label} on your own server`, prompt: 'The address you open it at in your browser. If it lives in a folder, include that too, such as example.com/git.', placeHolder: 'git.example.com', ignoreFocusOut: true,
      validateInput: (t) => (read(t) ? undefined : 'Type the server\'s address, such as git.example.com. It must use https.'),
    });
    const url = text && read(text);
    return url ? { host: url.hostname, web: url.origin + url.pathname.replace(/\/+$/, ''), kind: pick.service } : undefined;
  }

  /** Accounts on github.com sign in through the editor. The others need a token. */
  private async addAccount(host?: string): Promise<void> {
    const where = host ? { host, web: this.accounts.webOf(host), kind: kindOf(host) } : await this.pickHost();
    if (!where) return;
    if (where.host !== GITHUB) return this.askToken(where);
    try { await this.accounts.signIn(); } catch (e) {
      const token = 'Use an access token';
      if (await vscode.window.showWarningMessage(`Sign-in did not finish: ${(e as Error).message}`, token) === token) await this.askToken(where);
    }
  }

  private async askToken({ host, web, kind }: Place): Promise<void> {
    const name = hostName(host), title = `Add ${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name} account`;
    const ask = async (prompt: string, wrong: string, ok: RegExp, placeHolder?: string) => (await vscode.window.showInputBox({ title, prompt, placeHolder, ignoreFocusOut: true, validateInput: (t) => (ok.test(t.trim()) ? undefined : wrong) }))?.trim();
    const org = kind !== 'azure' ? undefined
      : (await ask('The name of your organization, as in dev.azure.com/contoso', 'Type only the name of the organization, such as contoso.', /^(https:\/\/dev\.azure\.com\/)?[A-Za-z0-9][A-Za-z0-9-]*\/?$/i, 'contoso'))?.replace(/^https:\/\/dev\.azure\.com\//i, '').replace(/\/$/, '');
    if (kind === 'azure' && !org) return;
    const { page, needs, how = '' } = ({
      github: { page: `${web}/settings/tokens/new?scopes=repo&description=PRConvoy`, needs: 'the "repo" scope' },
      gitlab: { page: `${web}/-/user_settings/personal_access_tokens?name=PRConvoy&scopes=api`, needs: 'the "api" scope' },
      bitbucket: { page: 'https://id.atlassian.com/manage-profile/security/api-tokens', needs: 'read access to user, workspace, repository and pull request, and write access to repository and pull request', how: ' Choose "Create API token with scopes", then Bitbucket.' },
      'bitbucket-server': { page: `${web}/plugins/servlet/access-tokens/manage`, needs: 'write access to repositories', how: ' It is called an HTTP access token, and must belong to your own account.' },
      gitea: { page: `${web}/user/settings/applications`, needs: 'read access to user, and read and write access to repository and issue' },
      azure: { page: `${web}/${org}/_usersSettings/tokens`, needs: 'the "Code (Read & write)" scope', how: ` Make it for the organization ${org}.` },
    } satisfies Record<HostKind, { page: string; needs: string; how?: string }> as Record<HostKind, { page: string; needs: string; how?: string }>)[kind];
    const make = { label: '$(link-external) Create a token on the website', detail: `It needs ${needs}.${how}${isExperimental(host, kind) ? ` Support for ${name} is experimental.` : ''}` };
    const have = { label: '$(key) I have a token', detail: `With ${needs}.` };
    const next = await vscode.window.showQuickPick([make, have], { title, ignoreFocusOut: true });
    if (!next) return;
    if (next === make) openExternal(page);
    const email = kind !== 'bitbucket' ? undefined : await ask('The email address of your Atlassian account', 'Type the email address you sign in to Bitbucket with.', /^\S+@\S+$/);
    if (kind === 'bitbucket' && !email) return;
    const token = (await vscode.window.showInputBox({ title, password: true, ignoreFocusOut: true, placeHolder: 'Paste the token here', prompt: `It needs ${needs}. It is kept in the editor's secret storage and sent only to ${name}.` }))?.trim();
    if (!token) return;
    const a = host === GITHUB ? await this.accounts.addToken(token) : await this.accounts.addHostToken({ host, web, kind, token, email, org });
    void vscode.window.showInformationMessage(`PRConvoy can now act as ${who(a)}.`);
  }

  // ---- Repos and their accounts ----

  async findRepos(): Promise<void> {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
    const started = Date.now();
    const { roots, truncated } = await findRepoRoots(folders, this.setting('repoSearchDepth', 8));
    const read = await Promise.all(roots.map((r) => readRepo(r)));
    this.repos = read.filter((r) => r !== undefined);
    // Says why a repo is missing from the list, once per change rather than on every refresh.
    const report = [`Found ${roots.length} repo(s), ${this.repos.length} on a host PRConvoy knows${truncated ? '. Stopped early, because this window holds very many folders' : ''}`,
      ...roots.filter((_, i) => !read[i]).map((r) => `Not listed, because its origin is missing or on a server you have no account for in PRConvoy: ${r}`)].join('\n');
    if (report !== this.searchReport) { this.searchReport = report; this.log.appendLine(`${report}\nThe search took ${Date.now() - started} ms.`); }
    if (truncated) this.notices.add('This window holds so many folders that some repos may be missing. Open a smaller folder, or lower the search depth in the settings.');
    this.windows = (await Promise.all(folders.map((f) => fs.realpath(f).catch(() => f))));
    this.repoTree.refresh();
  }

  private projectFor(i: QueueItem): string {
    const repo = this.repos.find((r) => [repoKey(r.base), repoKey(r.head)].includes(pathKey(i.pr.host, i.pr.repo)));
    return repo ? projectOf(repo.root, this.repos.map((r) => r.root), this.windows) : OTHER;
  }

  private accountOf(repo: LocalRepo): Account | undefined { return this.accounts.byId(this.memory.link(repoKey(repo.base))?.id); }

  /** One entry per repo, with every copy of it on this computer. The account belongs to the repo, not to a copy. */
  private byRepo(): { repo: LocalRepo; folders: string[] }[] {
    const out = new Map<string, { repo: LocalRepo; folders: string[] }>();
    for (const repo of this.repos) {
      const same = out.get(repoKey(repo.base));
      if (same) same.folders.push(repo.root); else out.set(repoKey(repo.base), { repo, folders: [repo.root] });
    }
    return [...out.values()];
  }

  private repoEntries(): RepoEntry[] {
    return this.byRepo().map(({ repo, folders }) => {
      const link = this.memory.link(repoKey(repo.base));
      const account = this.accounts.byId(link?.id);
      return { repo, folders, login: account ? who(account) : link?.login, signedOut: Boolean(link && !account) };
    });
  }

  /** Which signed-in accounts can reach a repo. */
  async reaches(repo: LocalRepo): Promise<Reach[]> {
    const all = await Promise.all(this.accounts.usable(repo.base.host).map(async (account): Promise<Reach | undefined> => {
      try {
        const gh = await this.accounts.client(account);
        const [base, head] = await Promise.all([repoAccess(gh, repo.base), repoAccess(gh, repo.head)]);
        return base && head ? { account, canPush: head.canPush } : undefined;
      } catch (e) { this.log.appendLine(withoutEmails(`${account.login}: ${(e as Error).message}`)); return undefined; }
    }));
    return all.filter((r) => r !== undefined);
  }

  async chooseAccount(repo: LocalRepo): Promise<void> {
    const name = fullName(repo.base);
    const host = repo.base.host;
    if (!this.accounts.usable(host).length) { await this.addAccount(host); if (!this.accounts.usable(host).length) return; }
    const reaches = await vscode.window.withProgress({ location: { viewId: 'prconvoy.repos' } }, () => this.reaches(repo));
    if (!reaches.length) { void vscode.window.showWarningMessage(`None of your ${hostName(host)} accounts can see ${name}. Add the account that owns it.`, 'Add account').then((x) => x && this.addAccount(host)); return; }
    const best = suggestAccount(repo.base, reaches)!;
    const items = [...reaches].sort((a, b) => Number(b.account.id === best.id) - Number(a.account.id === best.id))
      .map((r) => ({ label: r.account.login, description: [r.account.id === best.id ? 'suggested' : '', r.canPush ? 'can push' : 'can only read'].filter(Boolean).join(', '), account: r.account }));
    const pick = await vscode.window.showQuickPick(items, { title: `Which ${hostName(host)} account should act on ${name}?`, placeHolder: 'PRConvoy remembers this on your computer. Your git name, email and keys stay as they are.' });
    if (pick) await this.linkRepo(repo, pick.account);
  }

  async linkRepo(repo: LocalRepo, account: Account): Promise<void> {
    await this.memory.setLink(repo.base, { id: account.id, login: account.login });
    await this.refresh();
  }

  /** Looks for new branches after a push, using the editor's git extension when it is there. */
  private async watchPushes(): Promise<void> {
    try {
      const git = (await vscode.extensions.getExtension('vscode.git')?.activate())?.getAPI(1);
      if (!git) return;
      let timer: NodeJS.Timeout | undefined;
      const last = new Map<string, string>();
      const watch = (r: any) => this.subs.push(r.state.onDidChange(() => {
        // Only a push, fetch or branch switch matters, not every edited file.
        const h = r.state.HEAD, key = `${h?.name} ${h?.ahead} ${h?.behind} ${h?.upstream?.name}`, root = r.rootUri.fsPath;
        if (last.get(root) === key) return;
        last.set(root, key);
        clearTimeout(timer);
        timer = setTimeout(() => void this.refresh(), 3000);
      }));
      git.repositories.forEach(watch);
      this.subs.push(git.onDidOpenRepository(watch), new vscode.Disposable(() => clearTimeout(timer)));
    } catch (e) { this.log.appendLine(`Not watching for pushes: ${(e as Error).message}`); }
  }

  // ---- Refreshing ----

  /** Reads everything again. Calls made while it runs lead to one more run, not several. */
  refresh(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do { this.again = false; await this.refreshOnce(); } while (this.again);
    })().catch((e) => { this.log.appendLine(`Refresh failed: ${(e as Error).message}`); }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async refreshOnce(): Promise<void> {
    this.lastRefresh = Date.now();
    this.notices = new Set();
    await this.findRepos();
    const accounts = this.accounts.usable();
    await vscode.window.withProgress({ location: { viewId: 'prconvoy.queue' } }, async () => {
      const sightings: Sighting[] = [];
      const old = this.queue;
      await Promise.all(accounts.map(async (a) => {
        try {
          const r = await findPullRequests(await this.accounts.client(a), a, this.memory.reposOf(a.id));
          sightings.push(...r.sightings);
          if (r.truncated) this.notices.add(`${who(a)} has more than 50 pull requests in one search, so the oldest are not listed.`);
        } catch (e) {
          // Keep showing what this account saw last time, and say why it may be out of date.
          this.notices.add(`${who(a)}: ${(e as Error).message}`);
          for (const i of old) for (const view of i.views) if (view.account.id === a.id) sightings.push({ pr: i.pr, view });
        }
      }));
      this.queue = buildQueue(sightings, (repo) => this.memory.link(repo)?.id, this.accounts.own(), this.picked);
    });
    const ready = await this.findReady();
    this.readyCount = ready.branches.length;
    this.showState();
    if (this.open && !this.open.busy) this.sendOpenState(ready.branches, ready.problems);
    if (this.merge && !this.merge.busy) this.sendMergeState();
  }

  private showState(): void {
    void vscode.commands.executeCommand('setContext', 'prconvoy.hasAccounts', this.accounts.usable().length > 0);
    this.queueTree.refresh(); this.repoTree.refresh(); this.accountTree.refresh();
    const n = this.queue.filter((i) => i.section === 'review').length;
    this.queueView.badge = n ? { value: n, tooltip: `${n} pull request${n > 1 ? 's need' : ' needs'} your review` } : undefined;
    this.queueView.message = this.notices.size ? [...this.notices].join('\n') : undefined;
    this.status.text = `$(git-pull-request-create) ${this.readyCount}`;
    this.status.tooltip = `${branchesLabel(this.readyCount)} without a pull request. Click to open them together.`;
    this.status.accessibilityInformation = { label: `PRConvoy: ${branchesLabel(this.readyCount)} without a pull request` };
    if (this.readyCount) this.status.show(); else this.status.hide();
  }

  async findReady(): Promise<{ branches: ReadyBranch[]; problems: string[] }> {
    const problems: string[] = [];
    const seen = new Set<string>();
    const found = await Promise.all(this.repos.map(async (repo) => {
      const account = this.accountOf(repo);
      if (!account) return [];
      try { return await readyBranches(await this.accounts.client(account), repo, account, this.memory.lastBase(repo.base)); }
      catch (e) { problems.push(`${fullName(repo.base)}: ${(e as Error).message}`); return []; }
    }));
    // Two copies of one repo can both know a branch. It gets one pull request, from the copy that has it checked out.
    const branches = found.flat().sort((a, b) => Number(b.current) - Number(a.current)).filter((b) => { const k = `${repoKey(b.repo.head)} ${b.branch}`; return !seen.has(k) && seen.add(k); });
    return { branches, problems };
  }

  // ---- Opening together ----

  async showOpenPanel(): Promise<void> {
    if (this.open) { this.open.panel.reveal(); return; }
    const panel = new Panel<OpenToPanel, OpenFromPanel>(this.context.extensionUri, 'open', 'Open Pull Requests', (m) => this.onOpenMessage(m), () => { this.open = undefined; });
    this.open = { panel, ready: new Map(), opened: [], busy: false };
  }

  private sendOpenState(branches: ReadyBranch[], problems: string[], loading = false): void {
    const s = this.open;
    if (!s) return;
    if (!loading) s.ready = new Map(branches.map((b) => [b.id, b]));
    s.panel.post({
      type: 'state', loading, problems, draft: this.setting('draftByDefault', false), noAccounts: !this.accounts.usable().length,
      unlinked: this.byRepo().map((x) => x.repo).filter((r) => !this.accountOf(r)).map((r) => ({ root: r.root, repo: fullName(r.base) })),
      rows: [...s.ready.values()].map((b) => ({ id: b.id, repo: fullName(b.repo.base), folder: b.repo.root, branch: b.branch, account: who(b.account), current: b.current, bases: b.bases, base: b.base, title: b.title, body: b.body })),
    });
  }

  private async onOpenMessage(m: OpenFromPanel): Promise<void> {
    const s = this.open;
    if (!s) return;
    if (m.type === 'ready' || m.type === 'refresh') { this.sendOpenState([], [], true); await this.refresh(); }
    else if (m.type === 'addAccount') await vscode.commands.executeCommand('prconvoy.addAccount');
    else if (m.type === 'link') { const repo = this.repos.find((r) => r.root === m.root); if (repo) await this.chooseAccount(repo); }
    else if (m.type === 'external') openExternal(m.url);
    else if (m.type === 'base') { const b = s.ready.get(m.id); if (b?.bases.some((x) => x.name === m.base)) s.panel.post({ type: 'suggest', id: m.id, base: m.base, ...await suggestFor(b, m.base) }); }
    else if (m.type === 'open' && !s.busy) {
      s.busy = true;
      s.panel.post({ type: 'busy', busy: true });
      try {
        const { results, notes } = await this.openPulls(m.items, m.related, s);
        s.panel.post({ type: 'results', results, notes });
      } finally { s.busy = false; s.panel.post({ type: 'busy', busy: false }); }
      await this.refresh();
      // A host can take a few seconds to list a new pull request.
      this.later = setTimeout(() => void this.refresh(), 10_000);
    }
  }

  async openPulls(items: { id: string; base: string; title: string; body: string; draft: boolean }[], related: boolean, s: Pick<OpenSession, 'ready' | 'opened'>): Promise<{ results: OpenResult[]; notes: string[] }> {
    const requests = items.flatMap((i): OpenRequest[] => {
      const ready = s.ready.get(i.id);
      if (!ready || !ready.bases.some((b) => b.name === i.base) || !i.title.trim() || s.opened.some((o) => o.id === i.id)) return [];
      return [{ ready, base: i.base, title: i.title.trim(), body: i.body, draft: Boolean(i.draft) }];
    });
    const outcomes = await openAll(requests, this.accounts.client);
    for (const o of outcomes) if (o.ok) { s.opened.push(o.opened); await this.memory.setLastBase(o.opened.ready.repo.base, requests.find((r) => r.ready.id === o.id)!.base); }
    const notes = related && outcomes.some((o) => o.ok) ? await linkAll(s.opened, this.accounts.client) : [];
    return { notes, results: outcomes.map((o) => (o.ok ? { id: o.id, ok: true, url: o.opened.url, label: prLabel(o.opened.ready.repo.base.host, o.opened.repo, o.opened.number) } : o)) };
  }

  // ---- From uncommitted work to a pull request ----

  async showWork(repo?: LocalRepo): Promise<void> {
    if (!repo) {
      await this.findRepos();
      const open = vscode.window.activeTextEditor?.document.uri;
      const at = open?.scheme === 'file' ? await fs.realpath(open.fsPath).catch(() => open.fsPath) : undefined;
      const around = this.repos.filter((r) => at?.startsWith(r.root + path.sep)).sort((a, b) => b.root.length - a.root.length)[0];
      const items = [...this.repos].sort((a, b) => Number(b === around) - Number(a === around)).map((r) => ({ label: fullName(r.base), description: r === around ? 'the file you have open is here' : '', detail: r.root, repo: r }));
      if (!items.length) throw new Error('No repo on a host that PRConvoy knows was found in this window. For your own server, add an account on it first.');
      repo = items.length === 1 ? items[0].repo : (await vscode.window.showQuickPick(items, { title: 'Create a pull request from which repo?', matchOnDetail: true }))?.repo;
      if (!repo) return;
    }
    if (!this.accountOf(repo)) await this.chooseAccount(repo);
    const account = this.accountOf(repo);
    if (!account) return;
    const existing = this.works.get(repo.root);
    if (existing) { existing.panel.reveal(); return; }
    const root = repo.root;
    const panel = new Panel<WorkToPanel, WorkFromPanel>(this.context.extensionUri, 'work', `New PR: ${repo.base.name}`, (m) => this.onWorkMessage(root, m), () => { this.works.delete(root); });
    this.works.set(root, { panel, repo, account, busy: false, needsBranch: false, bases: [] });
  }

  private async loadWork(s: WorkSession): Promise<void> {
    s.account = this.accountOf(s.repo) ?? s.account;
    const { repo, account } = s;
    const work = await readWork(repo);
    const remote = await readRemoteState(await this.accounts.client(account), repo.base, repo.head, work.branch ? [work.branch] : []);
    const same = repoKey(repo.base) === repoKey(repo.head);
    s.branch = work.branch;
    s.needsBranch = !work.branch || (same && work.branch === remote.defaultBranch);
    const fromHere = remote.pulls.filter((p) => !p.merged && p.headOwner.toLowerCase() === repo.head.owner.toLowerCase());
    const open = s.needsBranch ? undefined : fromHere.find((p) => p.head === work.branch);
    s.existing = open;
    const names = (await remoteBranches(repo, repo.baseRemote)).map((b) => b.name).filter((n) => n !== work.branch || s.needsBranch);
    const bases = [{ name: remote.defaultBranch, note: 'default' }, ...names.filter((n) => n !== remote.defaultBranch).map((name) => { const p = same && fromHere.find((x) => x.head === name); return { name, note: p ? `open pull request #${p.number}` : undefined }; })];
    s.bases = bases.map((b) => b.name);
    const last = this.memory.lastBase(repo.base);
    const base = last && s.bases.includes(last) ? last : remote.defaultBranch;
    s.panel.post({
      type: 'state', repo: fullName(repo.base), folder: repo.root, account: who(account), isPrivate: remote.isPrivate, branch: work.branch, needsBranch: s.needsBranch, branchIdea: '',
      files: work.files, unpushed: work.unpushed, blocked: work.blocked, pushed: Boolean(work.branch && remote.pushed.has(work.branch)),
      bases, base, ...await this.workText(s, base), draft: this.setting('draftByDefault', false), existing: open && { label: prLabel(repo.base.host, fullName(repo.base), open.number), url: open.url },
    });
  }

  /** Nothing to suggest until there is a commit; the panel then takes the title from the commit message. */
  private async workText(s: WorkSession, base: string): Promise<{ title: string; body: string }> {
    const commits = await commitsSince(s.repo, base);
    return commits?.length ? suggestText(s.branch && !s.needsBranch ? s.branch : commits[commits.length - 1].subject, commits) : { title: '', body: '' };
  }

  private async onWorkMessage(root: string, m: WorkFromPanel): Promise<void> {
    const s = this.works.get(root);
    if (!s) return;
    if (m.type === 'external') return openExternal(m.url);
    if (m.type === 'file') return this.showLocalChange(s.repo, m.path);
    if (m.type === 'view') { if (s.made) await this.showReviewOf(s.account, fullName(s.repo.base), s.made); return; }
    if (m.type === 'base') { if (s.bases.includes(m.base)) s.panel.post({ type: 'suggest', base: m.base, ...await this.workText(s, m.base) }); return; }
    if (s.busy) return;
    s.busy = true;
    let made = false;
    try {
      if (m.type === 'go') made = await this.sendWork(s, m);
      else { s.panel.post({ type: 'busy', step: 'Reading your changes…' }); await this.loadWork(s); }
    } catch (e) {
      // Steps that already worked stay done, so read the repo again: a second try carries on from there.
      if (m.type === 'go') await this.loadWork(s).catch(() => {});
      s.panel.post({ type: 'error', text: (e as Error).message, helpUrl: e instanceof HostError ? e.helpUrl : undefined });
    } finally { s.busy = false; s.panel.post({ type: 'busy' }); }
    if (made) { await this.refresh(); clearTimeout(this.later); this.later = setTimeout(() => void this.refresh(), 10_000); }
  }

  private async sendWork(s: WorkSession, m: Extract<WorkFromPanel, { type: 'go' }>): Promise<boolean> {
    const { repo, account } = s;
    const step = (text: string) => s.panel.post({ type: 'busy', step: text });
    step('Checking…');
    if (this.accountOf(repo)?.id !== account.id) throw new Error('The account for this repo has changed. Check it and try again.');
    // A file can be open through a linked folder, so compare real paths.
    const dirty = await Promise.all(vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file').map(async (d) => ({ d, at: await fs.realpath(d.uri.fsPath).catch(() => d.uri.fsPath) })));
    const unsaved = dirty.filter((x) => x.at.startsWith(repo.root + path.sep)).map((x) => x.d);
    if (unsaved.length) {
      const names = unsaved.map((d) => path.relative(repo.root, d.uri.fsPath)).join('\n');
      if (!await this.confirm('Save these files first?', `They have changes that are not saved, so git can't see them yet.\n\n${names}`, 'Save')) throw new Error('Nothing was sent, because some files are not saved.');
      for (const d of unsaved) if (!await d.save()) throw new Error(`${path.basename(d.uri.fsPath)} could not be saved.`);
      throw new Error('Your files are saved. Check the list, then press the button again.');
    }
    const work = await readWork(repo);
    if (work.blocked) throw new Error(work.blocked);
    if (work.branch !== s.branch) throw new Error('You switched branches in the meantime. Check the details and try again.');
    const files = m.files.map((p) => work.files.find((f) => f.path === p));
    if (files.some((f) => !f)) throw new Error('Your files changed in the meantime. Check the list and try again.');
    const chosen = files.filter((f) => f !== undefined);
    if (chosen.length && !m.message) throw new Error('Write a commit message first.');
    if (!s.existing && (!m.title || !s.bases.includes(m.base))) throw new Error('Give the pull request a title and a base branch first.');
    if (!s.existing && !chosen.length && !(await commitsSince(repo, m.base))?.length) throw new Error(`There is nothing on this branch that ${m.base} doesn't have.`);
    const risky = chosen.filter((f) => f.risky);
    if (risky.length && !await this.confirm('Send files that may hold a password or key?', `${risky.map((f) => f.path).join('\n')}\n\nOnce pushed, they stay in the history on ${hostName(repo.base.host)} even if you delete them later.`, 'Send them')) throw new Error('Nothing was sent.');

    let branch = work.branch;
    if (s.needsBranch) {
      const problem = await branchNameProblem(repo, m.newBranch);
      if (problem) throw new Error(problem);
      if (m.newBranch === m.base) throw new Error('The new branch needs a different name from the base branch.');
      step('Creating the branch…');
      await startBranch(repo, m.newBranch);
      branch = m.newBranch;
    }
    if (!branch) throw new Error('No branch is checked out.');
    if (chosen.length) { step('Committing…'); await commitFiles(repo, chosen, m.message); }
    step('Pushing…');
    const gh = await this.accounts.client(account);
    await pushBranch(repo, branch, gh);
    if (s.existing) {
      s.made = s.existing.number;
      s.panel.post({ type: 'done', label: prLabel(repo.base.host, fullName(repo.base), s.existing.number), url: s.existing.url, text: 'Your work is in the pull request' });
      return true;
    }
    step('Opening the pull request…');
    const pr = await createPull(gh, { base: repo.base, head: repo.head, branch, into: m.base, title: m.title, body: m.body, draft: Boolean(m.draft) });
    await this.memory.setLastBase(repo.base, m.base);
    s.made = pr.number;
    s.panel.post({ type: 'done', label: prLabel(repo.base.host, fullName(repo.base), pr.number), url: pr.url, text: 'Pull request opened' });
    return true;
  }

  private async showLocalChange(repo: LocalRepo, file: string): Promise<void> {
    const work = await readWork(repo);
    const f = work.files.find((x) => x.path === file);
    if (!f) return;
    const uri = vscode.Uri.file(path.join(repo.root, f.path));
    if (f.kind === 'added') await vscode.commands.executeCommand('vscode.open', uri, { viewColumn: vscode.ViewColumn.Beside, preview: true });
    else await vscode.commands.executeCommand('git.openChange', uri);
  }

  private async showReviewOf(account: Account, repo: string, number: number): Promise<void> {
    const { pr, view } = await readPullRequest(await this.accounts.client(account), account, repo, number);
    const known = this.queue.find((i) => i.pr.id === pr.id);
    await this.showReview(known ?? { pr, views: [view], acting: account, section: 'blocked', reason: '' });
  }

  // ---- Reviewing ----

  async showReview(item: QueueItem): Promise<void> {
    const id = item.pr.id;
    const existing = this.reviews.get(id);
    if (existing) { existing.panel.reveal(); return; }
    const view = item.views.find((v) => v.account.id === item.acting.id)!;
    const panel = new Panel<ReviewToPanel, ReviewFromPanel>(this.context.extensionUri, 'review', labelOf(item.pr), (m) => this.onReviewMessage(id, m), () => { this.reviews.delete(id); });
    this.reviews.set(id, { panel, id, pr: item.pr, view, views: item.views, busy: false, load: 0 });
  }

  private async loadReview(s: ReviewSession): Promise<void> {
    const turn = ++s.load;
    const gh = await this.accounts.client(s.view.account);
    const now = await readPullRequest(gh, s.view.account, s.pr.repo, s.pr.number);
    const details = await readDetails(gh, now.pr);
    if (turn !== s.load || !this.reviews.has(s.id)) return;
    Object.assign(s, { pr: now.pr, view: now.view, details });
    // Its changes are on screen now, so this is the commit that may be merged.
    await this.memory.setSeen(now.pr, now.pr.headOid);
    this.sendReviewState(s, now.state);
    if (this.merge && !this.merge.busy) this.sendMergeState();
  }

  private sendReviewState(s: ReviewSession, state: string): void {
    const { pr, view, details: d } = s;
    if (!d) return;
    const acting = view.account, closed = state !== 'OPEN';
    const blocker = closed ? `it is ${state.toLowerCase()}` : mergeBlocker(pr, view);
    const own = approveBlocker(pr, acting, this.accounts.own());
    s.panel.post({
      type: 'state', label: labelOf(pr), title: pr.title, author: pr.author.login, base: pr.base, head: pr.head, commit: pr.headOid, url: pr.url, isDraft: pr.isDraft,
      open: !closed, merged: state === 'MERGED', createdAt: d.createdAt,
      status: closed ? (state === 'MERGED' ? 'Merged' : 'Closed') : blocker ? `Can't be merged yet: ${blocker}` : 'Ready to merge',
      acting: who(acting), actingId: acting.id, accounts: s.views.map((v) => ({ id: v.account.id, login: who(v.account) })),
      approveBlocked: closed ? 'It is no longer open.' : own,
      changesBlocked: closed ? 'It is no longer open.' : wrote(pr, acting) ? 'You wrote this pull request.' : undefined,
      mergeBlocked: blocker, warning: !closed && pr.mergeState === 'UNSTABLE' ? 'A check that isn\'t required has failed or is still running.' : undefined,
      methods: pr.methods.map((m) => ({ id: m, label: METHOD_LABEL[m] })), method: pr.defaultMethod, body: d.body,
      files: d.files.map(toDiff), filesTruncated: d.filesTruncated, filesUrl: d.filesUrl, viewed: d.files.filter((f) => f.blob && this.memory.viewed(pr)[f.path] === f.blob).map((f) => f.path), threads: d.threads,
      commits: d.commits, commitsTruncated: d.commitsTruncated,
      checks: d.checks, checksTruncated: d.checksTruncated, remarks: d.remarks, remarksTruncated: d.remarksTruncated,
    });
  }

  private async onReviewMessage(id: string, m: ReviewFromPanel): Promise<void> {
    const s = this.reviews.get(id);
    if (!s) return;
    if (m.type === 'external') return openExternal(m.url);
    if (m.type === 'file') return this.showDiff(s, m.path);
    if (m.type === 'viewed') { const f = s.details?.files.find((x) => x.path === m.path); if (f) await this.memory.setViewed(s.pr, f.path, m.on ? f.blob : undefined); return; }
    if (m.type === 'commit') {
      if (!s.details?.commits.some((c) => c.oid === m.oid)) return;
      try { const c = await readCommit(await this.accounts.client(s.view.account), s.pr, m.oid); s.panel.post({ type: 'commit', oid: m.oid, files: c.files.map(toDiff), truncated: c.truncated }); }
      catch (e) { s.panel.post({ type: 'error', text: `That commit could not be loaded. ${(e as Error).message}` }); }
      return;
    }
    if (s.busy) return;
    s.busy = true;
    s.panel.post({ type: 'busy', busy: true });
    let changed = false;
    try {
      if (m.type === 'ready' || m.type === 'refresh') await this.loadReview(s);
      else if (m.type === 'acting') {
        const v = s.views.find((x) => x.account.id === m.id);
        if (v) { this.picked.set(s.id, v.account.id); s.view = v; await this.loadReview(s); changed = true; }
      } else if (m.type === 'comment') {
        if (!m.text.trim()) return;
        await addComment(await this.accounts.client(s.view.account), s.pr, m.text.trim());
        s.panel.post({ type: 'sent', text: `Comment sent as ${who(s.view.account)}.` });
        await this.loadReview(s); changed = true;
      } else if (m.type === 'approve' || m.type === 'changes') {
        await this.review(s, m.type === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES', m.text.trim());
        s.panel.post({ type: 'sent', text: `${m.type === 'approve' ? 'Approved' : 'Changes requested'} as ${who(s.view.account)}.` });
        await this.loadReview(s); changed = true;
      } else if (m.type === 'merge') {
        const method = s.pr.methods.find((x) => x === m.method);
        if (!method) return;
        const [o] = await this.confirmAndMerge([{ pr: s.pr, account: s.view.account, oid: s.pr.headOid, method }]);
        if (!o) return;
        s.panel.post(o.state === 'merged' ? { type: 'sent', text: `Merged as ${who(s.view.account)}.` } : { type: 'error', text: o.message ?? 'Not merged.' });
        if (o.state === 'merged') { await this.loadReview(s); changed = true; }
      }
    } catch (e) { s.panel.post({ type: 'error', text: (e as Error).message }); }
    finally { s.busy = false; s.panel.post({ type: 'busy', busy: false }); }
    if (changed) await this.refresh();
  }

  /** Sends a verdict on exactly the commit on screen, after checking that it is still the latest. */
  async review(s: Pick<ReviewSession, 'pr' | 'view'>, verdict: Verdict, text: string): Promise<void> {
    const account = s.view.account;
    const own = verdict === 'APPROVE' ? approveBlocker(s.pr, account, this.accounts.own()) : undefined;
    if (own) throw new Error(own);
    if (verdict === 'REQUEST_CHANGES' && !text) throw new Error('Write what should change first.');
    const gh = await this.accounts.client(account);
    const now = await readPullRequest(gh, account, s.pr.repo, s.pr.number);
    if (now.state !== 'OPEN') throw new Error('It is no longer open.');
    if (now.pr.headOid !== s.pr.headOid) throw new Error('Someone pushed while you were reading. Refresh and look at the new changes first.');
    await submitReview(gh, s.pr, s.pr.headOid, verdict, text);
  }

  private async showDiff(s: ReviewSession, path: string): Promise<void> {
    const f = s.details?.files.find((x) => x.path === path);
    if (!f || !s.details) return;
    const account = s.view.account.id, repo = s.pr.repo;
    const left = fileUri({ account, repo, oid: s.details.mergeBase, path: f.previousPath ?? f.path, empty: f.status === 'added' });
    const right = fileUri({ account, repo: s.pr.headRepo ?? repo, oid: s.pr.headOid, path: f.path, empty: f.status === 'removed' });
    await vscode.commands.executeCommand('vscode.diff', left, right, `${f.path} (${labelOf(s.pr)})`, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  }

  // ---- Merging ----

  async confirmAndMerge(steps: MergeStep[], onStep: Parameters<typeof mergeInOrder>[2] = () => {}) {
    const one = steps.length === 1;
    const lines = steps.map((s, i) => `${one ? '' : `${i + 1}. `}${labelOf(s.pr)} into ${s.pr.base}\n${one ? '' : '    '}as ${who(s.account)}, ${METHOD_LABEL[s.method].toLowerCase()}, commit ${s.oid.slice(0, 7)}${s.pr.mergeState === 'UNSTABLE' ? '\n    A check that isn\'t required has not passed.' : ''}`);
    const ok = await this.confirm(one ? 'Merge this pull request?' : `Merge these ${steps.length} pull requests in this order?`, `${lines.join('\n')}\n\nMerging can't be undone from PRConvoy.`, one ? `Merge as ${who(steps[0].account)}` : `Merge ${steps.length}`);
    return ok ? mergeInOrder(steps, this.accounts.client, onStep) : [];
  }

  async showMergePanel(): Promise<void> {
    if (this.merge) { this.merge.panel.reveal(); return; }
    const panel = new Panel<MergeToPanel, MergeFromPanel>(this.context.extensionUri, 'merge', 'Merge Pull Requests', (m) => this.onMergeMessage(m), () => { this.merge = undefined; });
    this.merge = { panel, busy: false };
  }

  private mergeable(): QueueItem[] { return this.queue.filter((i) => !mergeBlocker(i.pr, i.views.find((v) => v.account.id === i.acting.id))); }

  private sendMergeState(): void {
    this.merge?.panel.post({ type: 'state', rows: this.mergeable().map((i) => ({
      id: i.pr.id, label: labelOf(i.pr), title: i.pr.title, account: who(i.acting), base: i.pr.base, note: i.reason, seen: this.memory.seen(i.pr) === i.pr.headOid,
      methods: i.pr.methods.map((m) => ({ id: m, label: METHOD_LABEL[m] })), method: i.pr.defaultMethod,
    })) });
  }

  /** Turns the panel's choice into steps, dropping anything that is not ready or was not looked at. */
  stepsFor(items: { id: string; method: string }[]): MergeStep[] {
    const ready = this.mergeable();
    return items.flatMap(({ id, method }): MergeStep[] => {
      const i = ready.find((x) => x.pr.id === id);
      const how = i?.pr.methods.find((x): x is MergeMethod => x === method);
      return i && how && this.memory.seen(i.pr) === i.pr.headOid ? [{ pr: i.pr, account: i.acting, oid: i.pr.headOid, method: how }] : [];
    });
  }

  private async onMergeMessage(m: MergeFromPanel): Promise<void> {
    const s = this.merge;
    if (!s) return;
    if (m.type === 'ready') this.sendMergeState();
    if (m.type === 'ready' || m.type === 'refresh') await this.refresh();
    else if (m.type === 'look') { const i = this.queue.find((x) => x.pr.id === m.id); if (i) await this.showReview(i); }
    else if (m.type === 'merge' && !s.busy) {
      const steps = this.stepsFor(m.items);
      if (steps.length !== m.items.length) { this.sendMergeState(); throw new Error('The list changed while you were choosing. Check it and try again.'); }
      s.busy = true;
      s.panel.post({ type: 'busy', busy: true });
      let ran = false;
      try { ran = (await this.confirmAndMerge(steps, (o) => s.panel.post({ type: 'step', ...o }))).length > 0; }
      finally { s.busy = false; s.panel.post({ type: 'busy', busy: false }); }
      if (ran) await this.refresh();
    }
  }
}
