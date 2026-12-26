import type * as vscode from 'vscode';
import { GITHUB } from '../core/hosts';
import { fullName, type PullRequest, type RepoName, repoKey } from '../core/types';

/** `repo` is the repo's name as its host writes it. */
interface Link { id: string; login: string; repo?: string }
/** Versions before 0.3 knew only GitHub and kept its bare number. */
const upgrade = (l: Link): Link => (typeof l.id === 'number' ? { ...l, id: `${GITHUB}:${l.id}` } : l);

/** What PRConvoy remembers on this computer. Holds no tokens, and is never written into a repo. */
export class Memory {
  constructor(private readonly state: vscode.Memento) {}

  private get<T>(key: string): Record<string, T> { return this.state.get<Record<string, T>>(`prconvoy.${key}`, {}); }
  private async set<T>(key: string, id: string, value: T | undefined, max = 2000): Promise<void> {
    const { [id]: _old, ...rest } = this.get<T>(key);
    const entries = Object.entries(rest);
    if (value !== undefined) entries.push([id, value]);
    await this.state.update(`prconvoy.${key}`, Object.fromEntries(entries.slice(-max)));
  }

  link(repo: string): Link | undefined { const l = this.get<Link>('links')[repo.toLowerCase()]; return l && upgrade(l); }
  /** The repos linked to one account, by the name its host uses. */
  reposOf(account: string): string[] { return Object.entries(this.get<Link>('links')).filter(([, l]) => upgrade(l).id === account).map(([key, l]) => l.repo ?? key); }
  setLink(repo: RepoName, link: { id: string; login: string } | undefined): Promise<void> { return this.set('links', repoKey(repo), link && { ...link, repo: fullName(repo) }); }

  lastBase(repo: RepoName): string | undefined { return this.get<string>('lastBase')[repoKey(repo)]; }
  setLastBase(repo: RepoName, base: string): Promise<void> { return this.set('lastBase', repoKey(repo), base); }

  /** Files ticked as viewed, each with the version that was viewed, so a file that changes later is unticked. */
  viewed(pr: PullRequest): Record<string, string> { return this.get<Record<string, string>>('viewed')[pr.id] ?? {}; }
  setViewed(pr: PullRequest, path: string, blob: string | undefined): Promise<void> {
    const { [path]: _old, ...rest } = this.viewed(pr);
    return this.set('viewed', pr.id, blob === undefined ? rest : { ...rest, [path]: blob }, 200);
  }

  /** The commit the person last looked at in PRConvoy. Only that commit may be merged. */
  seen(pr: PullRequest): string | undefined { return this.get<string>('seen')[pr.id]; }
  setSeen(pr: PullRequest, oid: string): Promise<void> { return this.set('seen', pr.id, oid); }
}
