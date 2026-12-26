import { build, context } from 'esbuild';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const prod = process.argv.includes('--production');
const common = { bundle: true, sourcemap: !prod, minify: prod, target: 'es2022', metafile: true };

/** The licences of the libraries inside the bundles ask for their text to come along. Fails the build if one is missing. */
function writeNotices(results) {
  const dirs = [...new Set(results.flatMap((r) => Object.keys(r.metafile.inputs)).flatMap((f) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(f)?.[1] ?? []))].sort();
  const parts = dirs.map((dir) => {
    const { name, version, license } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const file = readdirSync(dir).find((f) => /^licen[sc]e/i.test(f));
    if (!file) throw new Error(`No licence file found for ${name}`);
    return `${name} ${version} (${license})\n\n${readFileSync(path.join(dir, file), 'utf8').trim()}\n`;
  });
  writeFileSync('dist/THIRD_PARTY_NOTICES.txt', `PRConvoy includes these open-source libraries.\n\n${parts.join(`\n${'-'.repeat(72)}\n\n`)}`);
}
const targets = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', format: 'cjs', platform: 'node', external: ['vscode'] },
  { ...common, entryPoints: ['open', 'review', 'merge', 'work'].map((n) => `src/webview/client/${n}.ts`), outdir: 'dist/webview', format: 'iife', platform: 'browser' },
];
if (process.argv.includes('--watch')) for (const t of targets) await (await context(t)).watch();
else writeNotices(await Promise.all(targets.map((t) => build(t))));
