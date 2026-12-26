import * as vscode from 'vscode';
import { App } from './app';

export async function activate(context: vscode.ExtensionContext): Promise<App | undefined> {
  // The smoke test runs against a pretend GitHub on this computer. An installed copy only ever talks to the hosts the person signed in to.
  const testing = context.extensionMode === vscode.ExtensionMode.Test;
  const app = new App(context, testing ? process.env.PRCONVOY_TEST_API : undefined);
  context.subscriptions.push(app);
  const started = app.start();
  if (testing) { await started; return app; }
  void started.catch((e) => app.log.appendLine(`Start failed: ${(e as Error).message}`));
  return undefined;
}

export function deactivate(): void {}
