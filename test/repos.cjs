// Makes small git repos that look freshly pushed, without a network: the "pushed" branches are written as remote refs.
const { execFileSync } = require('node:child_process');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

exports.git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

exports.makeRepo = function makeRepo(dir, remote, branches) {
  const git = (...a) => exports.git(dir, ...a);
  const push = (b) => git('update-ref', `refs/remotes/origin/${b}`, `refs/heads/${b}`);
  mkdirSync(dir, { recursive: true });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', remote);
  writeFileSync(path.join(dir, 'readme.md'), 'hello\n');
  git('add', '-A'); git('commit', '-q', '-m', 'Start'); push('main');
  for (const { name, from = 'main', commits, pushed = true } of branches) {
    git('checkout', '-q', '-b', name, from);
    for (const c of commits) { writeFileSync(path.join(dir, `${c.replace(/\W+/g, '-')}.txt`), c); git('add', '-A'); git('commit', '-q', '-m', c); }
    if (pushed) push(name);
  }
};
