import { type Opened, relatedTo, suggestText, withRelated } from '../core/compose';
import { commitsBetween, isCutFrom, pushedBranches, remoteBranches } from '../core/git';
import { prLabel } from '../core/hosts';
import { type Account, fullName, type LocalRepo, repoKey } from '../core/types';
import { type Client, createPull, HostError, readBody, readRemoteState, writeBody } from '../hosts';

export interface BaseChoice { name: string; note?: string }

/** A pushed branch that has no pull request yet. */
export interface ReadyBranch {
  id: string;
  repo: LocalRepo;
  branch: string;
  account: Account;
  current: boolean;
  isPrivate: boolean;
  bases: BaseChoice[];
  base: string;
  title: string;
  body: string;
}

/** Pushed branches of one repo that have commits of their own and no open or merged pull request. */
export async function readyBranches(gh: Client, repo: LocalRepo, account: Account, lastBase: string | undefined): Promise<ReadyBranch[]> {
  const pushed = await pushedBranches(repo);
  if (!pushed.length) return [];
  const remote = await readRemoteState(gh, repo.base, repo.head, pushed.map((b) => b.name));
  const same = repoKey(repo.base) === repoKey(repo.head);
  const fromHere = remote.pulls.filter((p) => p.headOwner.toLowerCase() === repo.head.owner.toLowerCase());
  const candidates = pushed.filter((b) => remote.pushed.has(b.name) && !(same && b.name === remote.defaultBranch)
    && !fromHere.some((p) => p.head === b.name && (!p.merged || (p.headOid && b.oid.startsWith(p.headOid)))));
  if (!candidates.length) return [];
  const others = (await remoteBranches(repo, repo.baseRemote)).map((b) => b.name);
  const ready = await Promise.all(candidates.map(async (b): Promise<ReadyBranch | undefined> => {
    const stacked: BaseChoice[] = [];
    if (same) for (const p of fromHere) {
      if (!p.merged && p.head !== b.name && p.head !== remote.defaultBranch && others.includes(p.head) && await isCutFrom(repo, p.head, b.name)) stacked.push({ name: p.head, note: `open pull request #${p.number}` });
    }
    const bases: BaseChoice[] = [{ name: remote.defaultBranch, note: 'default' }, ...stacked];
    for (const name of others) if (name !== b.name && !bases.some((x) => x.name === name)) bases.push({ name });
    const base = lastBase && bases.some((x) => x.name === lastBase) ? lastBase : remote.defaultBranch;
    const commits = await commitsBetween(repo, base, b.name);
    if (commits && !commits.length) return undefined;
    return { id: `${repo.root}\n${b.name}`, repo, branch: b.name, account, current: b.current, isPrivate: remote.isPrivate, bases, base, ...suggestText(b.name, commits) };
  }));
  return ready.filter((r) => r !== undefined);
}

export async function suggestFor(b: ReadyBranch, base: string): Promise<{ title: string; body: string }> {
  return suggestText(b.branch, await commitsBetween(b.repo, base, b.branch));
}

export interface OpenRequest { ready: ReadyBranch; base: string; title: string; body: string; draft: boolean }
export interface OpenedPull extends Opened { id: string; number: number; ready: ReadyBranch }
export type OpenOutcome = { id: string; ok: true; opened: OpenedPull } | { id: string; ok: false; error: string; helpUrl?: string };
export type ClientFor = (account: Account) => Promise<Client>;

/** Opens each pull request on its own: one failing never stops or undoes another. */
export function openAll(requests: OpenRequest[], clientFor: ClientFor): Promise<OpenOutcome[]> {
  return Promise.all(requests.map(async ({ ready: r, base, title, body, draft }): Promise<OpenOutcome> => {
    try {
      const pr = await createPull(await clientFor(r.account), { base: r.repo.base, head: r.repo.head, branch: r.branch, into: base, title, body, draft });
      return { id: r.id, ok: true, opened: { id: r.id, number: pr.number, url: pr.url, repo: fullName(r.repo.base), isPrivate: r.isPrivate, ready: r } };
    } catch (e) {
      return { id: r.id, ok: false, error: (e as Error).message, helpUrl: e instanceof HostError ? e.helpUrl : undefined };
    }
  }));
}

/** Names the other pull requests in each one. Returns what the person should know about. */
export async function linkAll(opened: OpenedPull[], clientFor: ClientFor): Promise<string[]> {
  if (opened.length < 2) return [];
  const notes = await Promise.all(opened.map(async (o) => {
    const { shown, hidden } = relatedTo(o, opened);
    const name = prLabel(o.ready.repo.base.host, o.repo, o.number);
    try {
      const gh = await clientFor(o.ready.account);
      const before = await readBody(gh, o.ready.repo.base, o.number);
      const after = withRelated(before, shown, gh.kind.startsWith('bitbucket'));
      if (after !== before) await writeBody(gh, o.ready.repo.base, o.number, after);
      return hidden ? `${name} is public, so it doesn't mention ${hidden === 1 ? 'the private one' : `the ${hidden} private ones`}.` : undefined;
    } catch (e) {
      return `${name} was opened, but the links could not be added: ${(e as Error).message}`;
    }
  }));
  return notes.filter((n) => n !== undefined);
}
