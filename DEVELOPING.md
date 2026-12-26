# Developing PRConvoy

`npm install`, then `npm run build`. Press F5 in VS Code, or run `code --extensionDevelopmentPath="$PWD"`, to try it.

| Command | What it does |
|---|---|
| `npm test` | Quick tests, with real git repos in a temporary folder, a pretend GitHub, and played-back answers for the other hosts |
| `EDITOR_APP="/Applications/Cursor.app" npm run test:smoke` | Runs the extension inside an installed editor with an empty profile, against the pretend GitHub |
| `npm run test:smoke` | The same in a downloaded VS Code; `VSCODE_VERSION=1.95.0` picks the oldest supported one |
| `npm run package` | Builds the `.vsix` installer |

## Layout

- `src/core`: decisions with no editor and no network (remotes, git, the queue's rules, titles and links)
- `src/hosts`: one interface for every host (`types.ts`), the code for every host but GitHub, and the shared connection (`http.ts`), which a token never leaves. The rest of the app imports only from `index.ts`.
- `src/github`: the GitHub code behind that interface, for github.com and GitHub Enterprise. A token never leaves `client.ts`.
- `src/services`: accounts, opening together, merging in order, what is remembered
- `src/app.ts`: ties it to the editor, and checks everything a panel asks for
- `src/webview`: the panels. They send ids and typed text only, and have no network.

## Store pictures

The pictures in `media/screenshots` show the real panels with made-up repos and accounts. Never use a real repo in them.

## Adding a host

1. Give it a kind and a name in `src/core/hosts.ts`, and teach `src/core/remote.ts` its addresses.
2. Write the functions of `HostApi` for it in `src/hosts`, and add them to `index.ts`.
3. Let `src/services/accounts.ts` identify its accounts, and add it to the list in `pickHost` and `askToken` in `src/app.ts`.

When a host can't say whether a pull request may be merged, report it as `BLOCKED`. The tests for the other hosts (`test/hosts.test.ts`) play back answers written from each host's documentation, so add some for yours, but they don't replace a real account. Once someone has used a host for real, take it out of `EXPERIMENTAL` in `src/core/hosts.ts` and out of the README.

The pretend GitHub replaces the real one only when the editor itself is running tests (`ExtensionMode.Test`).
