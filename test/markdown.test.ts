import { beforeAll, describe, expect, it, vi } from 'vitest';

// Just enough of a page to build elements in.
class El { children: (El | string)[] = []; on: Record<string, () => void> = {}; constructor(readonly tag: string) {} setAttribute() {} addEventListener(k: string, f: () => void) { this.on[k] = f; } hasChildNodes() { return this.children.length > 0; } append(...c: (El | string)[]) { this.children.push(...c); } }
const sent: unknown[] = [];
vi.stubGlobal('document', { createElement: (t: string) => new El(t) });
vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => sent.push(m) }));
let markdown: (s: string) => unknown;
// Loaded once the page is there. Checked with the panels' own settings, not with these.
beforeAll(async () => { ({ markdown } = await vi.importActual<{ markdown: typeof markdown }>('../src/webview/client/markdown')); });
const read = (s: string) => markdown(s) as El;
const show = (e: El | string): string => (typeof e === 'string' ? e : `<${e.tag}>${e.children.map(show).join('')}</${e.tag}>`);
const inside = (s: string) => read(s).children.map(show).join('');

describe('text from pull requests', () => {
  it('shows the usual Markdown', () => {
    expect(inside('A **bold** `code` [link](https://a.example/x "title") *em* ~~no~~ <!-- hidden\n --> end')).toBe('<p>A <b>bold</b> <code>code</code> <button>link</button> <em>em</em> <s>no</s>  end</p>');
    expect(inside('| a | b |\n| --- | :-: |\n| 1 | 2 |')).toBe('<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>');
    expect(inside('- [x] done\n- **next**')).toBe('<ul><li>☑ done</li><li><b>next</b></li></ul>');
    expect(inside('never <!-- closed')).toBe('<p>never <!-- closed</p>');
  });
  it('never makes elements from HTML, or links to anything but https', () => {
    expect(inside('<img src=x onerror=alert(1)><script>alert(1)</script>')).toBe('<p>alert(1)</p>');
    expect(inside('[x](javascript:void) [y](command:foo) [z](http://a.example)')).toBe('<p>x y z</p>');
  });
  it('stays quick on text written to be slow', () => {
    const fill = (s: string) => s.repeat(Math.ceil(65_000 / s.length));
    const nasty = ['<!--', '[', '[a](', '[a](b ', '![', '`a', '``a`', '**a', '**', '__a', '~~a', '*a ', '*a', '**~~', '<a ', '```\n', '> ', '- ', '|-', '| ', '\n|', '# ', 'https://', '_', '\t'].flatMap((s) => [fill(s), `x|\n${fill(s)}x`]);
    nasty.push(`|\n${fill(' ')}x`, `-${fill(' ')}x`, `<a${fill(' ')}`, Array.from({ length: 350 }, (_, i) => '`'.repeat(i)).join('a'), `**${fill('a ')}`, `\`${fill('a')}`);
    for (const s of nasty) {
      const t = performance.now();
      read(s);
      expect(performance.now() - t, JSON.stringify(s.slice(0, 12))).toBeLessThan(2500);
    }
  }, 60_000);
});
