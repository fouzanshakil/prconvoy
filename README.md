# PRConvoy

**One pull request queue for all your accounts, in VS Code and Cursor.**

If some of your repos belong to one account and some to another, PRConvoy opens, reviews and merges their pull requests together, each under the right account.

![Reviewing a pull request in the editor, with the account it acts as](media/screenshots/review.png)

GitHub is the main one. GitLab, Bitbucket, Azure DevOps, Gitea, Forgejo and GitHub Enterprise work too, but are [experimental](#accounts-and-hosts) for now.

## Features

- **One account per repo.** PRConvoy finds the repos in your window and suggests which signed-in account each one belongs to. You confirm once per repo.
- **From changes to pull request.** Pick the files to commit, write a message, choose the base branch, and PRConvoy commits, pushes and opens the pull request.
- **Open together.** Push your branches as usual, then open all their pull requests from one panel. Each has its own base branch, title and draft switch, and they link to each other.
- **One queue.** Pull requests from every account sit in one list: needs your review, ready to merge, and blocked, with the reason. You can group it by project folder.
- **Review in the editor.** Read the conversation, step through the commits, and see every changed file with a file tree, unified or side by side. Approve, request changes or comment.
- **Merge in order.** Pick several, set the order, and confirm once.

![Opening two pull requests together under two accounts](media/screenshots/open-together.png)

![Merging two pull requests in order](media/screenshots/merge-in-order.png)

## Getting started

1. Open the PRConvoy view in the sidebar and choose **Add an account**. Do it again for each account.
2. Under **Repos in this window**, click a repo to choose its account.
3. Push a branch. The status bar shows how many pushed branches have no pull request. Click it to open them together.

PRConvoy needs git, and VS Code 1.95 or newer, or a Cursor built on it.

## Accounts and hosts

| Host | How you sign in |
|---|---|
| GitHub (github.com) | Your editor's own GitHub sign-in. If that doesn't work for an account, add it with an access token from the menu of the **Accounts** list. |
| GitLab, gitlab.com or your own server (**experimental**) | A personal access token with the `api` scope. |
| Bitbucket Cloud, bitbucket.org (**experimental**) | Your Atlassian email and an API token with scopes: read access to user, workspace, repository and pull request, and write access to repository and pull request. |
| GitHub Enterprise, your own server or ghe.com (**experimental**) | An access token with the `repo` scope. |
| Azure DevOps Services, dev.azure.com (**experimental**) | The name of your organization and a personal access token with the `Code (Read & write)` scope. Add one account for each organization. |
| Bitbucket Data Center (**experimental**) | An HTTP access token of your own account, with write access to repositories. |
| Gitea and Forgejo, including Codeberg and gitea.com (**experimental**) | An access token with read access to user, and read and write access to repository and issue. |

**Experimental** means that nobody has used PRConvoy with a real account on that host yet. Check what it did on the website until you trust it, and please [report what goes wrong](https://github.com/fouzanshakil/prconvoy/issues).

PRConvoy opens the page where you make the token. Repos on your own server show up once you have added an account on it. A server must use https.

## Rules it always follows

- Every button that changes something on a host names the account it will use.
- It commits only the files you tick, warns about files that may hold a password or key, and never pushes by force.
- You can't approve a pull request that one of your own accounts wrote.
- It merges only the commit you looked at. If someone pushes after that, you look again first.
- It never merges past branch protection, a missing review or a failing required check, even if you are an admin.
- A pull request in a public repo never mentions one in a private repo.
- When you merge several, the first one that can't be merged stops the ones after it.

## What differs between hosts

- **GitLab:** merge requests are called pull requests here. PRConvoy can't tell which commit an earlier review was for, so "changed since your review" isn't shown. Repos with merge trains turned on can be reviewed but not merged here.
- **Bitbucket:** reviews you were asked for show up only from repos that are open in your window and linked to an account, because Bitbucket has no list of them across repos. "Changed since your review" isn't shown here either.
- **Bitbucket merges:** Bitbucket can't be told which commit to merge or approve. PRConvoy checks for a new push right before, but one that lands in that last moment would still be included.
- **Bitbucket default reviewers** are not added to pull requests that PRConvoy opens.
- **Bitbucket Data Center:** a merge is locked to the version of the pull request that PRConvoy read a moment before, not to a commit.
- **Azure DevOps:** a vote is given to the pull request as it stands, not to a commit, so PRConvoy checks for a new push right before. Merges are locked to the commit. **Request changes** votes "Waiting for author". Reviews that were asked of a group show up only from repos open in your window and linked to an account. It sends no comparisons, so PRConvoy works them out, for the first 150 files.
- **Gitea and Forgejo:** they don't say whether a pull request has conflicts or is still being checked, so PRConvoy shows both as one reason. A draft is marked with `WIP:` in the title.

## Privacy

PRConvoy talks only to the hosts of the accounts you add: `api.github.com`, `gitlab.com`, `api.bitbucket.org`, `dev.azure.com`, `codeberg.org`, `gitea.com`, a ghe.com address, or your own server. A token goes only to the host it belongs to. PRConvoy collects nothing. Your editor keeps its own sign-ins, and a token you add is kept in the editor's secret storage. Which account belongs to which repo is remembered on your computer, never in the repo. Your git name, email and keys stay as they are. Pushing uses your own git first. If the host turns that away for an https repo, PRConvoy tries once more as the account linked to the repo.

## Not included yet

Commenting on single lines, Azure DevOps Server (the self-hosted one), and repos that use a merge queue or merge train (you can review those here, but merge them in the browser).

## Problems and ideas

Write them in the [issues](https://github.com/fouzanshakil/prconvoy/issues). **PRConvoy: Show Log** in the Command Palette opens the log, which helps. Read it before you share it, because it can name your repos.
