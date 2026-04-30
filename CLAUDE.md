# Claude — project notes

## TypeScript LSP

The `LSP` tool is available for TypeScript development. Use it as an option
when you want to:

- Resolve the exact shape of a type or function signature against the
  installed version of a dependency (e.g. `@github/copilot-sdk`).
- Find references / definitions across the repo without grepping.
- Verify that an imported name actually exists in the current package
  version.

Particularly valuable with `@github/copilot-sdk`, whose generated types have
drifted from upstream docs before — see commit `6c87e3d` for a prior fix-up
that was needed because a type shape was assumed instead of checked. Prefer
LSP over memory or vendored docs when shape correctness matters; the
vendored `.refs/copilot-sdk/` tree is a snapshot and may not match the
version in `node_modules`.
