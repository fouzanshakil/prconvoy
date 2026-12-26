# Changelog

## 0.5.1

Security fixes.

- A specially written comment can no longer freeze the review panel
- When PRConvoy pushes with a linked account's token, the repo's own git hooks can't see the token
- Email addresses that serve as account names are left out of the log

## 0.5.0

The first public release.

- Link each repo to one of your accounts, with a suggestion for each
- Create a pull request from your current changes: commit, push and open it in one go
- Open pull requests for several repos together, each under the right account, linked to each other
- One queue across accounts: needs your review, ready to merge, and blocked, with the reason
- Review in the editor, with the conversation, commits, checks, a file tree, and unified or split diffs
- Merge several in order, only at the commit you looked at
- Experimental: GitLab, Bitbucket Cloud and Data Center, Azure DevOps, Gitea, Forgejo and GitHub Enterprise
