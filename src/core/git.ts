import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { hostedRepo } from './remote';
import type { LocalRepo } from './types';

// Runs git safely: a repo's own config can name programs to run,
// so those settings are overridden, and nothing here downloads, writes or prompts.
export const SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'safe.bareRepository=explicit', '-c', 'log.showSignature=false'];

export function safeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: 'none', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete out[k];
  return out;
}

/** Full path of a program. Never looks in the current folder, where a repo could put its own git.exe. */
export async function findProgram(name: string): Promise<string | undefined> {
  const win = process.platform === 'win32';
  const usual = win ? [path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'cmd'), 'C:\\Windows\\System32\\OpenSSH'] : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  for (const d of [...(process.env.PATH ?? process.env.Path ?? '').split(path.delimiter), ...usual]) {
    if (!path.isAbsolute(d)) continue;
    const f = path.join(d, win ? `${name}.exe` : name);
    try { if ((await fs.stat(f)).isFile()) { await fs.access(f, fs.constants.X_OK); return f; } } catch { /* try the next one */ }
  }
  return undefined;
}

const programs = new Map<string, Promise<string | undefined>>();
async function run(name: string, cwd: string | undefined, args: string[]): Promise<{ ok: boolean; out: string }> {
  if (!programs.has(name)) programs.set(name, findProgram(name));
  const bin = await programs.get(name)!;
  if (!bin) { programs.delete(name); return { ok: false, out: '' }; }
  return new Promise((resolve) => {
    execFile(bin, args, { cwd, env: safeEnv(), timeout: 10_000, maxBuffer: 4 << 20, windowsHide: true }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') }));
  });
}
const git = (cwd: string, ...args: string[]) => run('git', cwd, [...SAFE_CONFIG, ...args]);

const sshHosts = new Map<string, Promise<string | undefined>>();
/** The real host behind an ssh alias, from the person's own ssh config. Makes no connection. */
export function resolveSshHost(alias: string): Promise<string | undefined> {
  if (!sshHosts.has(alias)) sshHosts.set(alias, run('ssh', undefined, ['-G', alias]).then((r) => /^hostname (.+)$/m.exec(r.out)?.[1].trim()));
  return sshHosts.get(alias)!;
}
export function forgetSshHosts(): void { sshHosts.clear(); }

/** Folders that hold downloaded or generated code. Repos inside them belong to someone else. */
const SKIP = new Set([
  'node_modules', 'bower_components', 'vendor', 'dist', 'build', 'out', 'target', 'venv', 'site-packages', 'Pods', 'Carthage', 'DerivedData', 'Library',
  '.git', '.venv', '.cache', '.npm', '.pnpm-store', '.yarn', '.nvm', '.pyenv', '.rbenv', '.rustup', '.cargo', '.gradle', '.m2', '.terraform', '.next', '.nuxt', '.turbo', '.tox', '.build', '.dart_tool',
  '.pub-cache', '.oh-my-zsh', '.vscode-test', '.vscode-server', '.cursor-server', '.Trash',
]);

const contains = (parent: string, child: string): boolean => { const r = path.relative(parent, child); return r === '' || (r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)); };

/** The repo that a linked folder is part of: the folder itself, or one above it. */
async function repoAround(dir: string): Promise<string | undefined> {
  for (let d = dir; ; d = path.dirname(d)) {
    if (await fs.lstat(path.join(d, '.git')).then(() => true, () => false)) return d;
    if (d === path.dirname(d)) return undefined;
  }
}

export interface SearchLimits { repos?: number; folders?: number }

/**
 * Folders with a .git inside, at most `depth` levels below each root, nearest first. Looks in dot-folders and follows
 * linked folders. Every folder is known by its real path, so a loop ends and a repo reached in two ways is listed once.
 */
export async function findRepoRoots(roots: string[], depth: number, limits: SearchLimits = {}): Promise<{ roots: string[]; truncated: boolean }> {
  const maxRepos = limits.repos ?? 100, maxFolders = limits.folders ?? 20_000;
  const real = (p: string) => fs.realpath(p).catch(() => undefined);
  const tops = (await Promise.all(roots.map(real))).filter((r) => r !== undefined);
  const found = new Set<string>();
  const visited = new Set<string>();
  let level = tops.map((dir) => ({ dir, left: depth }));
  while (level.length) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += 32) {
      const batch = level.slice(i, i + 32).filter(({ dir }) => !visited.has(dir) && visited.add(dir));
      const lists = await Promise.all(batch.map(({ dir }) => fs.readdir(dir, { withFileTypes: true }).catch(() => [])));
      for (const [k, { dir, left }] of batch.entries()) {
        if (lists[k].some((e) => e.name === '.git')) found.add(dir);
        if (left <= 0) continue;
        for (const e of lists[k]) {
          if (SKIP.has(e.name)) continue;
          const at = path.join(dir, e.name);
          if (e.isDirectory()) next.push({ dir: at, left: left - 1 });
          else if (e.isSymbolicLink()) {
            const to = await real(at);
            // A link up to a folder that holds the window's own folder would search the whole disk.
            if (!to || tops.some((t) => contains(to, t)) || !(await fs.stat(to).then((x) => x.isDirectory(), () => false))) continue;
            const inside = tops.some((t) => contains(t, to));
            const repo = inside ? undefined : await repoAround(to);
            if (repo) found.add(repo);
            // Outside the window, look only a little further than the link itself.
            next.push({ dir: to, left: inside ? left - 1 : Math.min(left - 1, 2) });
          }
        }
      }
      if (found.size >= maxRepos || visited.size >= maxFolders) return { roots: [...found].slice(0, maxRepos), truncated: true };
    }
    level = next;
  }
  return { roots: [...found], truncated: false };
}

/** The repo a folder pushes to, or undefined when its origin is on a host PRConvoy doesn't know. */
export async function readRepo(root: string, sshHost = resolveSshHost): Promise<LocalRepo | undefined> {
  const remotes = (await git(root, 'remote')).out.split('\n').map((s) => s.trim()).filter(Boolean);
  const headRemote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : undefined;
  if (!headRemote) return undefined;
  const address = async (r: string, push = false) => hostedRepo((await git(root, 'remote', 'get-url', ...(push ? ['--push'] : []), '--', r)).out.split('\n')[0], sshHost);
  const head = await address(headRemote, true) ?? await address(headRemote);
  if (!head) return undefined;
  const other = headRemote !== 'upstream' && remotes.includes('upstream') ? await address('upstream') : undefined;
  // A pull request can't cross from one host to another.
  const up = other?.host === head.host ? other : undefined;
  return { root, head, base: up ?? head, headRemote, baseRemote: up ? 'upstream' : headRemote };
}

export interface PushedBranch { name: string; oid: string; current: boolean; date: number }

/** Local branches that have been pushed, current one first, then newest. */
export async function pushedBranches(repo: LocalRepo, limit = 10): Promise<PushedBranch[]> {
  const [cur, locals, remotes] = await Promise.all([
    git(repo.root, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    git(repo.root, 'for-each-ref', '--format=%(refname)', 'refs/heads'),
    remoteBranches(repo, repo.headRemote),
  ]);
  const current = cur.out.trim();
  const mine = new Set(locals.out.split('\n').filter(Boolean).map((r) => r.slice('refs/heads/'.length)));
  return remotes.filter((b) => mine.has(b.name)).map((b) => ({ ...b, current: b.name === current }))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.date - a.date).slice(0, limit);
}

export async function remoteBranches(repo: LocalRepo, remote: string): Promise<{ name: string; oid: string; date: number }[]> {
  const prefix = `refs/remotes/${remote}/`;
  const r = await git(repo.root, 'for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(objectname)%09%(committerdate:unix)', prefix);
  return r.out.split('\n').filter(Boolean).map((l) => l.split('\t')).map(([ref, oid, date]) => ({ name: ref.slice(prefix.length), oid, date: Number(date) })).filter((b) => b.name !== 'HEAD');
}

export interface Commit { subject: string; body: string }

/** Commits on `head` that are not on `base`, oldest first. Undefined when either is not known on this computer. */
export async function commitsBetween(repo: LocalRepo, base: string, head: string, limit = 50): Promise<Commit[] | undefined> {
  const r = await git(repo.root, 'log', '--no-color', '--reverse', `--max-count=${limit}`, '--format=%s%x1f%b%x1e', `refs/remotes/${repo.baseRemote}/${base}..refs/remotes/${repo.headRemote}/${head}`, '--');
  if (!r.ok) return undefined;
  return parseLog(r.out);
}

export function parseLog(out: string): Commit[] {
  return out.split('\x1e').map((s) => s.replace(/^\n/, '')).filter(Boolean).map((s) => { const [subject, body = ''] = s.split('\x1f'); return { subject, body: body.trim() }; });
}

/** True when `branch` was cut from `parent`: everything on parent is also on branch. */
export async function isCutFrom(repo: LocalRepo, parent: string, branch: string): Promise<boolean> {
  return (await git(repo.root, 'merge-base', '--is-ancestor', `refs/remotes/${repo.headRemote}/${parent}`, `refs/remotes/${repo.headRemote}/${branch}`)).ok;
}
