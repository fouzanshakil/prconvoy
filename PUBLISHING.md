# Publishing

Releases are published by hand from the **Publish** workflow (`.github/workflows/publish.yml`). It runs only on `main`.

## One-time setup

1. **Repository visibility.** The store page loads its screenshots from this repository, so they show only while it is public. Its links to the source and issues need that too.
2. **VS Code Marketplace.** Open the publisher `fouzanshakil` at <https://marketplace.visualstudio.com/manage>, then **Trusted Publishing**, and create a policy for this repository. A policy for another repository does not cover it:
   - Repository owner: `fouzanshakil`
   - Repository: `prconvoy`
   - Workflow: `publish.yml`
   - Environment: leave empty

   No token is needed. If the repository is private, the workflow has to run within 48 hours of creating the policy.
3. **Open VSX.** Log in at <https://open-vsx.org>, generate an access token, and save it as the secret `OVSX_PAT` of this repository. Never commit it or paste it anywhere else. A new account must first sign the Publisher Agreement there.

## Each release

1. Update `version` in `package.json` and `package-lock.json`, and add the version to `CHANGELOG.md`.
2. Merge to `main` and wait for CI to pass.
3. Open **Actions > Publish > Run workflow**, choose the stores, and run it on `main`.

A version that has been published cannot be uploaded again. If one store fails, run the workflow again with only that store ticked.
