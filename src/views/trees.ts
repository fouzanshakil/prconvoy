import * as vscode from 'vscode';
import { GITHUB, hostName, isExperimental, labelOf, who } from '../core/hosts';
import type { AccountEntry } from '../services/accounts';
import type { LocalRepo, QueueItem, Section } from '../core/types';
import { fullName } from '../core/types';

abstract class Tree<T> implements vscode.TreeDataProvider<T> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  refresh(): void { this.changed.fire(); }
  abstract getTreeItem(e: T): vscode.TreeItem;
  abstract getChildren(e?: T): T[];
}

const SECTIONS: { id: Section; label: string; icon: string; color: string }[] = [
  { id: 'review', label: 'Needs your review', icon: 'eye', color: 'charts.yellow' },
  { id: 'ready', label: 'Ready to merge', icon: 'git-merge', color: 'charts.green' },
  { id: 'blocked', label: 'Blocked', icon: 'circle-slash', color: 'charts.red' },
];

/** The pull requests of one project folder, inside one section. */
export interface Group { section: Section; project: string }
export const OTHER = 'Not in this window';

export class QueueTree extends Tree<Section | Group | QueueItem> {
  /** `projectOf` names the project folder a repo is in, or is undefined when grouping is off. */
  constructor(private readonly items: () => QueueItem[], private readonly projectOf: () => ((i: QueueItem) => string) | undefined) { super(); }
  getChildren(e?: Section | Group | QueueItem): (Section | Group | QueueItem)[] {
    if (!e) return SECTIONS.map((s) => s.id).filter((s) => this.items().some((i) => i.section === s));
    const of = this.projectOf();
    if (typeof e === 'string') {
      const mine = this.items().filter((i) => i.section === e);
      if (!of) return mine;
      return [...new Set(mine.map(of))].sort((a, b) => Number(a === OTHER) - Number(b === OTHER) || a.localeCompare(b)).map((project) => ({ section: e, project }));
    }
    return 'project' in e && of ? this.items().filter((i) => i.section === e.section && of(i) === e.project) : [];
  }
  getTreeItem(e: Section | Group | QueueItem): vscode.TreeItem {
    if (typeof e === 'string') {
      const s = SECTIONS.find((x) => x.id === e)!;
      const t = new vscode.TreeItem(s.label, e === 'blocked' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
      t.id = e; t.iconPath = new vscode.ThemeIcon(s.icon, new vscode.ThemeColor(s.color)); t.description = String(this.items().filter((i) => i.section === e).length);
      return t;
    }
    if ('project' in e) {
      const parts = e.project.split('/');
      const t = new vscode.TreeItem(parts.pop()!, vscode.TreeItemCollapsibleState.Expanded);
      const n = this.getChildren(e).length;
      t.id = `${e.section}:${e.project}`; t.iconPath = new vscode.ThemeIcon(e.project === OTHER ? 'cloud' : 'folder'); t.tooltip = e.project;
      t.description = [parts.join('/'), String(n)].filter(Boolean).join(' · ');
      return t;
    }
    const t = new vscode.TreeItem(e.pr.title);
    t.id = e.pr.id;
    t.description = `${labelOf(e.pr)} · as ${who(e.acting)} · ${e.reason}`;
    t.tooltip = `${e.pr.title}\n${labelOf(e.pr)} by ${e.pr.author.login}\n${e.pr.head} into ${e.pr.base}\nActing as ${who(e.acting)}: ${e.reason}`;
    t.contextValue = 'pr';
    t.iconPath = new vscode.ThemeIcon(e.pr.isDraft ? 'git-pull-request-draft' : 'git-pull-request', new vscode.ThemeColor(e.pr.isDraft ? 'descriptionForeground' : 'charts.green'));
    t.command = { command: 'prconvoy.review', title: 'Review Pull Request', arguments: [e] };
    return t;
  }
}

export interface RepoEntry { repo: LocalRepo; /** Every copy of it in this window. */ folders: string[]; login?: string; signedOut?: boolean }

export class RepoTree extends Tree<RepoEntry> {
  constructor(private readonly repos: () => RepoEntry[]) { super(); }
  getChildren(e?: RepoEntry): RepoEntry[] { return e ? [] : this.repos(); }
  getTreeItem(e: RepoEntry): vscode.TreeItem {
    const t = new vscode.TreeItem(fullName(e.repo.base));
    t.id = e.repo.root;
    t.description = `${e.login ? `as ${e.login}${e.signedOut ? ' (signed out)' : ''}` : 'choose an account'}${e.folders.length > 1 ? ` · ${e.folders.length} copies` : ''}`;
    t.tooltip = [hostName(e.repo.base.host), ...e.folders].join('\n');
    t.contextValue = e.login ? 'repo.linked' : 'repo.unlinked';
    t.iconPath = new vscode.ThemeIcon(e.login && !e.signedOut ? 'repo' : 'question');
    if (!e.login || e.signedOut) t.command = { command: 'prconvoy.linkRepo', title: 'Choose the Account for This Repo', arguments: [e] };
    return t;
  }
}

export class AccountTree extends Tree<AccountEntry> {
  constructor(private readonly accounts: () => readonly AccountEntry[]) { super(); }
  getChildren(e?: AccountEntry): AccountEntry[] { return e ? [] : [...this.accounts()]; }
  getTreeItem(e: AccountEntry): vscode.TreeItem {
    const t = new vscode.TreeItem(e.account?.login ?? e.label);
    t.id = `${e.host}:${e.label}`;
    const place = e.host === GITHUB ? '' : `${hostName(e.host)}${isExperimental(e.host) ? ' (experimental)' : ''} · `;
    t.description = place + (e.problem ?? (e.account ? (e.account.source === 'token' ? 'access token' : 'signed in') : 'click to allow PRConvoy to use it'));
    t.tooltip = e.problem;
    t.contextValue = !e.editorAccount ? 'account.token' : 'account.editor';
    t.iconPath = new vscode.ThemeIcon(e.problem ? 'warning' : e.account ? 'account' : 'lock');
    if (!e.account && !e.problem && e.editorAccount) t.command = { command: 'prconvoy.allowAccount', title: 'Allow PRConvoy to Use This Account', arguments: [e] };
    return t;
  }
}
