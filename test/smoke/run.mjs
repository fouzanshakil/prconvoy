// Smoke test: starts a real editor with the built extension and a pretend GitHub, and runs suite.cjs inside it.
// Usage: npm run build && npm run test:smoke            (downloads VS Code; VSCODE_VERSION picks a version)
//        EDITOR_APP="/Applications/Cursor.app" npm run test:smoke   (uses an editor that is already installed)
// The editor gets an empty profile and home, so your own settings and sign-ins are never read.
import { runTests } from '@vscode/test-electron';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fake from '../fake-github.cjs';
import repos from '../repos.cjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'prc-')));
const user = path.join(home, 'data', 'User');
const work = path.join(home, 'work');
mkdirSync(user, { recursive: true });
writeFileSync(path.join(user, 'settings.json'), JSON.stringify({ 'telemetry.telemetryLevel': 'off', 'workbench.startupEditor': 'none', 'extensions.ignoreRecommendations': true, 'update.mode': 'none', 'chat.disableAIFeatures': true }));

const gh = await fake.startFakeGitHub();
repos.makeRepo(path.join(work, 'blog'), 'https://github.com/ana/blog.git', [{ name: 'feat/search', commits: ['Add search'] }]);
repos.makeRepo(path.join(work, 'shop'), 'https://github.com/ana-studio/shop.git', [{ name: 'feat/search', commits: ['Search API'] }]);
gh.repos['ana/blog'].branches.push('feat/search');
gh.repos['ana-studio/shop'].branches.push('feat/search');

const app = process.env.EDITOR_APP;
const macOS = app && path.join(app, 'Contents', 'MacOS');
let failed = false;
try {
  await runTests({
    ...(app ? { vscodeExecutablePath: path.join(macOS, readdirSync(macOS)[0]) } : { version: process.env.VSCODE_VERSION || 'stable' }),
    extensionDevelopmentPath: path.resolve(here, '../..'),
    extensionTestsPath: path.join(here, 'suite.cjs'),
    launchArgs: [work, '--disable-extensions', '--disable-workspace-trust', '--use-inmemory-secretstorage', '--user-data-dir', path.join(home, 'data')],
    extensionTestsEnv: { HOME: home, USERPROFILE: home, PRCONVOY_TEST_API: gh.url, PRCONVOY_TEST_TOKENS: JSON.stringify(fake.TOKENS) },
  });
} catch (e) { failed = true; console.error('Smoke test failed:', e.message ?? e); }
await gh.close();
rmSync(home, { recursive: true, force: true, maxRetries: 3 });
process.exit(failed ? 1 : 0);
