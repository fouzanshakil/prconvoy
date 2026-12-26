import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { countLines, comparePatch } from '../src/core/patches';
import type { LocalRepo } from '../src/core/types';
import { branchNameProblem, commitFiles, commitsSince, pushBranch, readWork, startBranch } from '../src/core/work';
import { git, makeRepo } from './repos.cjs';

const linked = { web: 'https://github.com', gitEnv: () => ({}) };
let root: string, far: string, repo: LocalRepo;
const put = (f: string, text: string) => { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), text); };

beforeEach(() => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'prconvoy-')));
  root = path.join(dir, 'blog'); far = path.join(dir, 'far.git');
  makeRepo(root, far, []);
  git(dir, 'init', '-q', '--bare', '-b', 'main', far);
  for (const [k, v] of [['user.name', 'demo'], ['user.email', 'demo@example.com'], ['commit.gpgsign', 'false'], ['core.hooksPath', path.join(dir, 'none')]]) git(root, 'config', k, v);
  git(root, 'push', '-q', 'origin', 'main');
  const name = { host: 'github.com', owner: 'ana', name: 'blog' };
  repo = { root, head: name, base: name, headRemote: 'origin', baseRemote: 'origin' };
});

describe('from changes to a pushed branch', () => {
  it('commits only the ticked files, and pushes them on a new branch', async () => {
    put('old name.md', 'moved\n'.repeat(5)); put('gone.md', 'x\n'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'More'); git(root, 'push', '-q', 'origin', 'main');
    put('readme.md', 'hello again\n'); put('src/né w.ts', 'new\n'); put('.env', 'KEY=1\n'); put('left.md', 'not ticked\n');
    renameSync(path.join(root, 'old name.md'), path.join(root, 'new name.md')); git(root, 'add', '-A', '--', 'old name.md', 'new name.md', 'left.md');
    rmSync(path.join(root, 'gone.md'));
    const work = await readWork(repo);
    expect(work.files.map((f) => [f.path, f.kind, f.risky])).toEqual([['.env', 'added', true], ['gone.md', 'deleted', false], ['left.md', 'added', false], ['new name.md', 'renamed', false], ['readme.md', 'modified', false], ['src/né w.ts', 'added', false]]);
    expect(await branchNameProblem(repo, 'main')).toContain('already exists');
    expect(await branchNameProblem(repo, '--force')).toBeTruthy();
    await startBranch(repo, 'feat/new');
    await commitFiles(repo, work.files.filter((f) => !['.env', 'left.md'].includes(f.path)), 'Tidy up\n\nWith a reason.');
    expect(git(root, 'diff', '--name-status', '--no-renames', '-z', 'HEAD~1', 'HEAD').split('\0').filter(Boolean)).toEqual(['D', 'gone.md', 'A', 'new name.md', 'D', 'old name.md', 'M', 'readme.md', 'A', 'src/né w.ts']);
    expect((await readWork(repo)).files.map((f) => f.path)).toEqual(['.env', 'left.md']);
    expect(await commitsSince(repo, 'main')).toEqual([{ subject: 'Tidy up', body: 'With a reason.' }]);
    await pushBranch(repo, 'feat/new', linked);
    expect(git(far, 'rev-parse', 'feat/new')).toBe(git(root, 'rev-parse', 'HEAD'));
    expect((await readWork(repo)).unpushed).toEqual([]);
  });
  it('never forces a push over someone else\'s commits', async () => {
    git(root, 'commit', '-q', '--allow-empty', '-m', 'Theirs'); git(root, 'push', '-q', 'origin', 'main');
    const theirs = git(root, 'rev-parse', 'HEAD');
    git(root, 'reset', '-q', '--hard', 'HEAD~1'); git(root, 'commit', '-q', '--allow-empty', '-m', 'Mine');
    await expect(pushBranch(repo, 'main', linked)).rejects.toThrow(/Pull them first/);
    expect(git(far, 'rev-parse', 'main')).toBe(theirs);
  });
  it('waits for a merge with conflicts to be finished', async () => {
    git(root, 'checkout', '-qb', 'other'); put('readme.md', 'one\n'); git(root, 'commit', '-qam', 'One');
    git(root, 'checkout', '-q', 'main'); put('readme.md', 'two\n'); git(root, 'commit', '-qam', 'Two');
    try { git(root, 'merge', 'other'); } catch { /* the conflict is the point */ }
    expect((await readWork(repo)).blocked).toContain('conflicts');
  });
});

describe('comparing two versions of a file', () => {
  it('makes patches that git can apply', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'prconvoy-')), f = path.join(dir, 'f');
    git(dir, 'init', '-q');
    let seed = 7;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 60; i++) {
      const lines = (n: number) => Array.from({ length: n }, () => `l${rnd(12)}`);
      const a = lines(1 + rnd(40)), b = a.flatMap((l) => (rnd(5) === 0 ? [] : rnd(5) === 0 ? [l, `n${rnd(9)}`] : [l]));
      const before = a.join('\n') + (rnd(3) ? '\n' : ''), after = b.length ? b.join('\n') + (rnd(3) ? '\n' : '') : 'z\n';
      const patch = comparePatch(before, after);
      if (before === after) { expect(patch).toBeUndefined(); continue; }
      writeFileSync(f, before); writeFileSync(path.join(dir, 'p'), `--- a/f\n+++ b/f\n${patch}\n`);
      git(dir, 'apply', 'p');
      expect(readFileSync(f, 'utf8')).toBe(after);
    }
  });
  it('handles new, emptied and huge files', () => {
    expect(comparePatch('', 'a\nb\n')).toBe('@@ -0,0 +1,2 @@\n+a\n+b');
    expect(comparePatch('a\n', '')).toBe('@@ -1,1 +0,0 @@\n-a');
    const big = (p: string) => Array.from({ length: 20_000 }, (_, i) => p + i).join('\n');
    expect(countLines(comparePatch(big('a'), big('b'))!)).toEqual({ additions: 20_000, deletions: 20_000 });
  });
});
