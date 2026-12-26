import * as vscode from 'vscode';
import type { Account } from '../core/types';
import { type Client, readFile } from '../hosts';

export const SCHEME = 'prconvoy';
interface Where { account: string; repo: string; oid: string; path: string; empty?: boolean }

/** The address of a file at a commit. Holds no secret; `empty` stands for the missing side of an added or deleted file. */
export function fileUri(w: Where): vscode.Uri {
  return vscode.Uri.from({ scheme: SCHEME, path: `/${w.path}`, query: JSON.stringify(w) });
}

/** Read-only files straight from the host, so the editor's own diff view can show text and images. */
export class HostFiles implements vscode.FileSystemProvider {
  private readonly cache = new Map<string, Promise<Uint8Array>>();
  readonly onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>().event;
  constructor(private readonly byId: (id: string) => Account | undefined, private readonly clientFor: (a: Account) => Promise<Client>) {}

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const w = JSON.parse(uri.query) as Where;
    if (w.empty) return Promise.resolve(new Uint8Array());
    let p = this.cache.get(uri.query);
    if (!p) {
      const account = this.byId(w.account);
      p = account ? this.clientFor(account).then((gh) => readFile(gh, w.repo, w.path, w.oid)) : Promise.reject(new Error('That account is no longer signed in.'));
      this.cache.set(uri.query, p);
      p.catch(() => this.cache.delete(uri.query));
      if (this.cache.size > 50) this.cache.delete(this.cache.keys().next().value!);
    }
    return p;
  }
  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: (await this.readFile(uri)).byteLength };
  }
  watch(): vscode.Disposable { return new vscode.Disposable(() => {}); }
  readDirectory(): never { throw vscode.FileSystemError.NoPermissions(); }
  createDirectory(): never { throw vscode.FileSystemError.NoPermissions(); }
  writeFile(): never { throw vscode.FileSystemError.NoPermissions(); }
  delete(): never { throw vscode.FileSystemError.NoPermissions(); }
  rename(): never { throw vscode.FileSystemError.NoPermissions(); }
}
