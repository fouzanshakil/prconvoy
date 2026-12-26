// Runs inside the editor. No test framework: throw to fail.
const vscode = require('vscode');
const assert = require('node:assert/strict');
const pkg = require('../../package.json');

const step = async (name, fn) => { await fn(); console.log(`  ok - ${name}`); };
const until = async (what, fn) => {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error(`Timed out waiting for ${what}`);
};
const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs);

exports.run = async function run() {
  console.log(`PRConvoy smoke test in ${vscode.env.appName} ${vscode.version}`);
  const app = await vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`).activate();
  const tokens = JSON.parse(process.env.PRCONVOY_TEST_TOKENS);
  const asked = [];
  app.confirm = async (...a) => { asked.push(a.join('\n')); return true; };

  await step('every command is registered', async () => {
    const all = new Set(await vscode.commands.getCommands(true));
    assert.deepEqual(pkg.contributes.commands.map((c) => c.command).filter((c) => !all.has(c)), []);
  });
  await step('two accounts work side by side', async () => {
    for (const t of Object.values(tokens)) await app.accounts.addToken(t);
    assert.deepEqual(app.accounts.usable().map((a) => a.login), ['ana', 'ana-studio']);
  });
  await step('both repos are found, and each is reachable from the right account', async () => {
    await app.refresh();
    assert.equal(app.repos.length, 2);
    for (const repo of app.repos) {
      const reach = (await app.reaches(repo)).filter((r) => r.canPush);
      assert.deepEqual(reach.map((r) => r.account.login), [repo.head.owner]);
      await app.linkRepo(repo, reach[0].account);
    }
  });
  await step('the panels load their scripts and ask for data', async () => {
    await vscode.commands.executeCommand('prconvoy.openPanel');
    await until('the open panel', () => app.open?.ready.size === 2);
    await vscode.commands.executeCommand('prconvoy.mergePanel');
    await until('the merge panel tab', () => tabs().some((t) => t.label === 'Merge Pull Requests'));
  });
  await step('two pull requests open under two accounts, linked', async () => {
    const items = [...app.open.ready.values()].map((r) => ({ id: r.id, base: r.base, title: r.title, body: r.body, draft: false }));
    const { results } = await app.openPulls(items, true, app.open);
    assert.deepEqual(results.map((r) => r.ok), [true, true]);
    await app.refresh();
    assert.deepEqual(app.queue.map((i) => `${i.pr.repo} ${i.acting.login} ${i.section}`).sort(), ['ana-studio/shop ana-studio ready', 'ana/blog ana ready']);
    assert.equal(app.readyCount, 0);
  });
  await step('nothing merges before it was looked at', async () => {
    assert.equal(app.stepsFor(app.queue.map((i) => ({ id: i.pr.id, method: 'squash' }))).length, 0);
  });
  await step('looking at one shows its details, and a changed file opens as a diff', async () => {
    // One at a time: an editor doesn't load a panel that is covered before it was ever shown.
    for (const i of app.queue) {
      await vscode.commands.executeCommand('prconvoy.review', i);
      await until(`the review of ${i.pr.repo}`, () => app.memory.seen(i.pr) === i.pr.headOid);
    }
    const s = [...app.reviews.values()].find((r) => r.pr.repo === 'ana-studio/shop');
    await app.showDiff(s, 'readme.md');
    const diff = await until('the diff', () => tabs().find((t) => t.input instanceof vscode.TabInputTextDiff));
    const text = async (u) => (await vscode.workspace.openTextDocument(u)).getText();
    assert.deepEqual([await text(diff.input.original), await text(diff.input.modified)], ['old text\n', 'new text\n']);
  });
  await step('your own pull request can\'t be approved from your other account', async () => {
    const i = app.queue.find((x) => x.pr.repo === 'ana/blog');
    const other = app.accounts.usable().find((a) => a.login === 'ana-studio');
    await assert.rejects(app.review({ pr: i.pr, view: { ...i.views[0], account: other } }, 'APPROVE', ''), /also one of your accounts/);
  });
  await step('both merge in order, after one confirmation that names accounts, repos and bases', async () => {
    const steps = app.stepsFor(app.queue.map((i) => ({ id: i.pr.id, method: 'squash' })));
    const out = await app.confirmAndMerge(steps);
    assert.deepEqual(out.map((o) => o.state), ['merged', 'merged']);
    assert.equal(asked.length, 1);
    for (const word of ['ana/blog#1 into main', 'ana-studio/shop#1 into main', 'as ana,', 'as ana-studio,']) assert.ok(asked[0].includes(word), `${word} missing from: ${asked[0]}`);
    await app.refresh();
    assert.equal(app.queue.length, 0);
  });
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
};
