import { randomBytes } from 'crypto';
import * as vscode from 'vscode';
import { CSS } from './style';

/** One locked-down web panel: its own script only, no network, and no HTML from outside. */
export class Panel<In, Out extends { type: string }> implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private readonly subs: vscode.Disposable[] = [];
  private alive = true;

  constructor(extensionUri: vscode.Uri, script: 'open' | 'review' | 'merge' | 'work', title: string, onMessage: (m: Out) => Promise<void> | void, onClose: () => void) {
    const dir = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
    this.panel = vscode.window.createWebviewPanel(`prconvoy.${script}`, title, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [dir], retainContextWhenHidden: true });
    this.panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'icon.svg');
    this.subs.push(
      this.panel.webview.onDidReceiveMessage((m: Out) => {
        if (!m || typeof m.type !== 'string') return;
        Promise.resolve().then(() => onMessage(m)).catch((e) => vscode.window.showErrorMessage(`PRConvoy: ${(e as Error).message}`));
      }),
      this.panel.onDidDispose(() => { this.alive = false; for (const s of this.subs) s.dispose(); onClose(); }));
    const nonce = randomBytes(16).toString('hex');
    const src = this.panel.webview.asWebviewUri(vscode.Uri.joinPath(dir, `${script}.js`));
    this.panel.webview.html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">${CSS}</style></head><body><main id="app"${script === 'review' ? '' : ' class="narrow"'}>Loading…</main><div id="say" role="status" aria-live="polite"></div>
<script nonce="${nonce}" src="${src}"></script></body></html>`;
  }

  post(m: In): void { if (this.alive) void this.panel.webview.postMessage(m); }
  reveal(): void { this.panel.reveal(); }
  set title(t: string) { this.panel.title = t; }
  dispose(): void { this.panel.dispose(); }
}

/** Opens a web address that came from a host, and only a secure one. */
export function openExternal(url: string): void {
  if (/^https:\/\//i.test(url)) void vscode.env.openExternal(vscode.Uri.parse(url, true));
}
