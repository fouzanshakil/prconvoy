import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { type Commit, findProgram, parseLog, SAFE_CONFIG, safeEnv } from './git';
import { hostName } from './hosts';
import type { LocalRepo } from './types';

// Committing and pushing for the person. Everything here runs the way their own terminal would: their name, their
// signing, their hooks. It never forces, never amends and never touches a file they did not tick.

export interface WorkFile { path: string; from?: string; kind: 'added' | 'modified' | 'deleted' | 'renamed'; /** Looks like it holds a password or key. */ risky: boolean }
export interface Work {
  /** Undefined when no branch is checked out. */
  branch?: string;
  files: WorkFile[];
  /** Subjects of commits that are not pushed yet, newest first. */
  unpushed: string[];
  /** What must be sorted out in git first. */
  blocked?: string;
}

interface Ran { ok: boolean; out: string; err: string }
async function run(cwd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; timeout?: number } = {}): Promise<Ran> {
  const bin = await findProgram('git');
  if (!bin) throw new Error('Git was not found on this computer.');
  return new Promise((resolve) => {
    const child = execFile(bin, args, { cwd, env: opts.env ?? safeEnv(), timeout: opts.timeout ?? 20_000, maxBuffer: 32 << 20, windowsHide: true },
      (e, out, err) => resolve({ ok: !e, out: String(out ?? ''), err: e && (e as { killed?: boolean }).killed ? 'It took too long and was stopped.' : String(err ?? '') }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}
const read = (repo: LocalRepo, ...args: string[]) => run(repo.root, [...SAFE_CONFIG, ...args]);

/** The person's own environment, minus anything that could open a prompt nobody can see. */
function writeEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never', GIT_EDITOR: 'true', LC_ALL: 'C' };
  for (const k of Object.keys(env)) if (/^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_ASKPASS|SSH_ASKPASS|GIT_CURL_VERBOSE|GIT_TRACE.*)$/.test(k)) delete env[k];
  return { ...env, ...extra };
}

const RISKY = /(^|\/)(\.env(?!\.(example|sample|template)$)(\..+)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml)|service-account.*\.json)$|\.(pem|key|p12|pfx|jks|keystore)$/i;

/** Reads `git status --porcelain=v2 -z`. */
export function parseStatus(out: string): { files: WorkFile[]; conflicts: boolean } {
  const files: WorkFile[] = [];
  let conflicts = false;
  const add = (p: string, kind: WorkFile['kind'], from?: string) => files.push({ path: p, kind, risky: kind !== 'deleted' && RISKY.test(p), ...(from ? { from } : {}) });
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const s = parts[i];
    // A folder here is a separate repo inside this one, which must not be swallowed into it.
    if (s.startsWith('? ')) { if (!s.endsWith('/')) add(s.slice(2), 'added'); }
    else if (s.startsWith('u ')) conflicts = true;
    else if (s.startsWith('1 ')) {
      const f = s.split(' '), p = f.slice(8).join(' ');
      add(p, f[1].includes('D') ? 'deleted' : f[1][0] === 'A' ? 'added' : 'modified');
    } else if (s.startsWith('2 ')) { const f = s.split(' '); add(f.slice(9).join(' '), 'renamed', parts[++i]); }
  }
  // A file deleted in the index but present again on disk is reported twice. It is simply changed.
  for (const f of files.filter((x) => x.kind === 'added')) {
    const gone = files.findIndex((x) => x.kind === 'deleted' && x.path === f.path);
    if (gone >= 0) { files.splice(gone, 1); f.kind = 'modified'; }
  }
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), conflicts };
}

export async function readWork(repo: LocalRepo): Promise<Work> {
  const [head, status, gitDir] = await Promise.all([
    read(repo, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
    read(repo, 'status', '--porcelain=v2', '-z', '--untracked-files=all'),
    read(repo, 'rev-parse', '--absolute-git-dir'),
  ]);
  if (!status.ok) throw new Error('Git could not read this repo.');
  const branch = head.out.trim() || undefined;
  const { files, conflicts } = parseStatus(status.out);
  const has = (f: string) => fs.lstat(path.join(gitDir.out.trim(), f)).then(() => true, () => false);
  const [merging, rebasing, applying, picking] = await Promise.all(['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD'].map(has));
  const log = await read(repo, 'log', '--no-color', '--max-count=50', '--format=%s', 'HEAD', '--not', `--remotes=${repo.headRemote}`, '--');
  return {
    branch, files, unpushed: log.ok ? log.out.split('\n').filter(Boolean) : [],
    blocked: conflicts ? 'Some files have conflicts. Resolve them first.' : merging ? 'A merge is in progress. Finish it first.' : rebasing || applying ? 'A rebase is in progress. Finish it first.' : picking ? 'A cherry-pick is in progress. Finish it first.' : undefined,
  };
}

/** Commits on the checked-out branch that the pushed base does not have, oldest first. */
export async function commitsSince(repo: LocalRepo, base: string): Promise<Commit[] | undefined> {
  const r = await read(repo, 'log', '--no-color', '--reverse', '--max-count=50', '--format=%s%x1f%b%x1e', `refs/remotes/${repo.baseRemote}/${base}..HEAD`, '--');
  return r.ok ? parseLog(r.out) : undefined;
}

export async function branchNameProblem(repo: LocalRepo, name: string): Promise<string | undefined> {
  if (!name || name.startsWith('-') || !(await read(repo, 'check-ref-format', '--branch', name)).ok) return 'That is not a valid branch name.';
  if ((await read(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`)).ok || (await read(repo, 'show-ref', '--verify', '--quiet', `refs/remotes/${repo.headRemote}/${name}`)).ok) return `A branch called ${name} already exists.`;
  return undefined;
}

/** Starts a branch from where the person is now. Their changes stay in place. */
export async function startBranch(repo: LocalRepo, name: string): Promise<void> {
  const problem = await branchNameProblem(repo, name);
  if (problem) throw new Error(problem);
  const r = await run(repo.root, ['switch', '--no-track', '-c', name], { env: writeEnv(), timeout: 60_000 });
  if (!r.ok) throw new Error(`The branch could not be created. ${lastWords(r)}`);
}

/** Commits exactly these files. Anything else, staged or not, stays as it is. */
export async function commitFiles(repo: LocalRepo, files: WorkFile[], message: string): Promise<void> {
  const env = writeEnv();
  const names = (list: string[]) => list.map((p) => `${p}\0`).join('');
  const fromFile = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  // Git only commits a path it already knows, so new files are staged first.
  const fresh = files.filter((f) => f.kind === 'added' || f.kind === 'renamed').map((f) => f.path);
  if (fresh.length) {
    const a = await run(repo.root, ['add', ...fromFile], { env, input: names(fresh), timeout: 120_000 });
    if (!a.ok) throw new Error(`The files could not be added. ${lastWords(a)}`);
  }
  const all = files.flatMap((f) => (f.from ? [f.from, f.path] : [f.path]));
  const c = await run(repo.root, ['commit', '--only', '-m', message, ...fromFile], { env, input: names(all), timeout: 300_000 });
  if (!c.ok) throw new Error(`Nothing was committed. ${lastWords(c)}`);
}

const NO_ACCESS = /could not read (Username|Password)|Authentication failed|Permission to .* denied|Permission denied|Repository not found|returned error: 40[13]|terminal prompts disabled|Access denied/i;

/**
 * Pushes one branch, never by force. The person's own git goes first, as in their terminal. If the host turns that away
 * and the repo uses https, it tries once more as the account linked to the repo.
 */
export async function pushBranch(repo: LocalRepo, branch: string, linked: { web: string; gitEnv(): Record<string, string> }): Promise<void> {
  const host = hostName(repo.head.host);
  const upstream = Boolean((await read(repo, 'for-each-ref', '--format=%(upstream)', `refs/heads/${branch}`)).out.trim());
  const push = (config: string[], env: NodeJS.ProcessEnv) => run(repo.root, [...config, 'push', ...(upstream ? [] : ['--set-upstream']), repo.headRemote, `refs/heads/${branch}:refs/heads/${branch}`], { env, timeout: 600_000 });
  let r = await push([], writeEnv());
  if (!r.ok && NO_ACCESS.test(r.err)) {
    const url = (await read(repo, 'remote', 'get-url', '--push', '--', repo.headRemote)).out.trim();
    if (isUnder(url, linked.web)) {
      // Git hands its environment to hooks, and this push has a token in it. So the repo's own check runs first, without the token, and no hook runs after that.
      await runPrePush(repo, branch, url);
      const submodules = (await read(repo, 'config', '--get', 'push.recurseSubmodules')).out.trim().toLowerCase() === 'on-demand' ? ['-c', 'push.recurseSubmodules=check'] : [];
      r = await push(['-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', ...submodules], writeEnv(linked.gitEnv()));
    }
  }
  if (r.ok) return;
  if (/non-fast-forward|fetch first|tip of your current branch is behind/i.test(r.err)) throw new Error(`The branch on ${host} has commits you don't have here. Pull them first, then try again.`);
  if (/without `?workflow`? scope/i.test(r.err)) throw new Error('GitHub needs an extra permission to change workflow files. Push this branch from your terminal, then come back.');
  if (NO_ACCESS.test(r.err)) throw new Error(`${host} did not accept the push to ${repo.head.owner}/${repo.head.name}. Check that git on this computer is signed in to an account that can push there.`);
  throw new Error(`The push did not go through. ${lastWords(r)}`);
}

/** Runs the repo's pre-push hook, if it has one, with what git itself would tell it. */
async function runPrePush(repo: LocalRepo, branch: string, url: string): Promise<void> {
  const oid = async (ref: string) => (await read(repo, 'rev-parse', '--verify', '--quiet', ref)).out.trim();
  const ref = `refs/heads/${branch}`, mine = await oid(ref), theirs = await oid(`refs/remotes/${repo.headRemote}/${branch}`) || '0'.repeat(mine.length);
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'prconvoy-'));
  try {
    const refs = path.join(dir, 'refs');
    await fs.writeFile(refs, `${ref} ${mine} ${ref} ${theirs}\n`);
    const h = await run(repo.root, ['hook', 'run', '--ignore-missing', `--to-stdin=${refs}`, 'pre-push', '--', repo.headRemote, url], { env: writeEnv(), timeout: 600_000 });
    if (h.ok) return;
    if (/is not a git command/i.test(h.err)) throw new Error('This push needs git 2.36 or newer. Update git, or push this branch from your terminal, then come back.');
    throw new Error(`The repo's pre-push check stopped the push. ${lastWords(h)}`);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

/** Whether an https address is on this server, and in its folder if it lives in one. */
const isUnder = (url: string, web: string): boolean => { try { const u = new URL(url); return u.protocol === 'https:' && `${u.origin}${u.pathname}`.toLowerCase().startsWith(`${web.toLowerCase()}/`); } catch { return false; } };

/** The end of what git or a hook said, without addresses that could hold a password. */
function lastWords(r: Ran): string {
  const text = (r.err.trim() || r.out.trim()).replace(/(https?:\/\/)[^@/\s]*@/g, '$1').split('\n').slice(-6).join('\n');
  return text ? `Git said: ${text}` : '';
}
