# Working on DeepStudent

[Project governance](.github/GOVERNANCE.md) is authoritative for branches, reviews, required checks, releases, and the public repository surface.

- Before editing, check the branch, HEAD, working tree, staged changes, and intended base commit. Prefer a separate worktree and a short-lived branch for each PR.
- Leave other contributors’ and agents’ uncommitted work and staging areas untouched. Coordinate before editing shared files such as workflows, lockfiles, schemas, or IPC contracts.
- Keep each PR focused on one product or maintenance goal. Separate unrelated changes and explain how to reproduce generated files.
- Leave release versions in the manifest, package files, and app configuration to the release process. Never use `[skip ci]`. Maintainers review and merge release PRs.
- Before committing, run checks relevant to the change and inspect the staged diff and attachments for secrets, private data, and internal working notes. Run `npm run check:public-surface` with new files staged.
