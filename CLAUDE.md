# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Cannon is a DevOps tool for EVM chains designed for testing, deploying, and publishing smart contracts. This is a monorepo structured around a core builder engine with multiple packages and applications.

## This fork

This repository, `alxwlw/cannon`, is a fork of `usecannon/cannon`. The sections below are upstream's, with fork notes inline where they differ.

- **Branches and PRs:** the default branch and the base of every PR is `dev`. PRs are opened as drafts.
- **Published packages:** the fork publishes three packages, `@alxwlw/cannon-builder`, `@alxwlw/cannon-cli` and `@alxwlw/cannon-mcp`, under one version of their own, `3.0.0` and up, with `[DRY_RUN=1] scripts/publish-fork.sh` (dist-tag `latest`). The version comes from Changesets: a change a user will notice ships with a file in `.changeset/` (`pnpm changeset --patch @usecannon/cli -m '…'`, workspace names), and `pnpm run release:version` in a release PR writes the version and the changelogs of the three packages (the `fixed` group of `.changeset/config.json`); `changeset publish` is not used. The script rewrites the cli dependency on the builder to `npm:@alxwlw/cannon-builder@$VERSION`. Only the repository owner publishes; agents and CI run the script only with `DRY_RUN=1`, and `PACK_OUT=<dir>` then keeps the rewritten manifests and the `npm pack --dry-run --json` file lists, which `scripts/check-pack.mjs` checks. The script also rewrites the cli dependency of `packages/mcp` to `npm:@alxwlw/cannon-cli@$VERSION`. `check-pack.mjs` compares builder and cli with the published packages, and mcp with nothing (`published: false`). The other workspace packages (`registry`, `lsp`, `hardhat-cannon`, `skill`, `website`, `api`, `repo`, `indexer`, `safe-app-backend`) are not published by the fork.
- **Fork zone:** `pnpm build`, `pnpm test` and the test workflow cover only the fork's packages: `packages/{builder,cli,lsp,mcp,skill,registry,hardhat-cannon}` and `examples/*`. `pnpm test` runs no example tests, and `lsp` is not built (it has no TypeScript sources). `website`, `api`, `repo`, `indexer` and `safe-app-backend` stay in the tree as upstream code outside these scripts; `pnpm build:website` still builds the website by hand.
- **Toolchain:** `engines.node` is `>=22` in the root `package.json`, `packages/builder`, `packages/cli` and `packages/mcp`. `test.yml` runs the `test` job on Node 22 and 24, plus Node 26 as a non-blocking job (`continue-on-error`). That job takes proto from the canon setup action (`alxwlw/stack/.github/actions/setup@v1`) and Node from `PROTO_NODE_VERSION`, and the moon task `root:test` compares the major it runs on with `EXPECTED_NODE_MAJOR`; the `e2e` and `pack` jobs take Node from `setup-node`. `gates.yml` takes Node from `.prototools`, the pin of the canon. `test-e2e.yml` uses the same Node matrix as `test.yml`. Foundry is pinned to `v1.11.0` in `test.yml`. The CLI refuses an anvil older than `MIN_ANVIL_VERSION` (`1.0.0`, `packages/cli/src/util/anvil-version.ts`): `versionCheck` (before anvil starts) and `ensureFoundryCompatibility` (`cannon build`, `run`, `setup`) both use it. The package manager is the pnpm of `packageManager`; dependency build scripts do not run, and `allowBuilds` in `pnpm-workspace.yaml` keeps them off. `.prototools` comes from the `@alxwlw/canon` canon (node, pnpm, bun, moon, uv and the pins of the guardrails tools; its versions are the source); `gates.yml` runs on the node pin of the canon, the `pack` job on the Node 26 that `setup-node` gives, and the Node 22/24/26 matrix of `test` and `e2e` stays.
- **CI:** `test.yml` and `gates.yml` run in the fork: on push and pull_request to `main`, `alpha` and `dev`, and by hand with `gh workflow run <file> --ref <branch>`. `test.yml` has three jobs, `test`, `e2e` and `pack`; `test` and `e2e` run on Node 22 and 24 (26 is non-blocking). `test` runs the tests with `moon run root:test`. `test` and `e2e` install only the fork zone (the `--filter` list in the workflow). `pack` runs on Node 26, runs `DRY_RUN=1 scripts/publish-fork.sh` (it packs the three packages) and then `scripts/check-pack.mjs` against the file lists of the dist-tag `PACK_REFERENCE_TAG` (`latest`); only builder and cli are compared with a reference. It fails on a broken build, a missing entry point, a missing file root or a `workspace:` dependency. The `e2e` job runs `local.bats` (`pnpm --filter @usecannon/cli run test-e2e-local`): no secrets and no forks of its own over secret RPCs; it uses public network services (GitHub, solc and Solar downloads, the public registry, and a public RPC that one step of "Test - Basic Capabilities" may fail against). `gates.yml` calls the reusable `alxwlw/stack/.github/workflows/gates.yml@v1`, which runs the moon tasks `root:lint` and `root:format` on `ubuntu-latest` (the repository sets no variable that picks another runner). `root:lint` is two tasks, `root:lint-js` (oxlint, `pnpm lint:js`) and `root:lint-sol` (solhint, `pnpm lint:sol`); `root:format` is the format check (`pnpm format:check`, oxfmt and prettier). `gates.yml` installs the whole workspace, the upstream packages included (`pnpm install --frozen-lockfile`), takes Node from `.prototools` and builds nothing. The call names `test` as `elsewhere` (it runs in `test.yml`) and `typecheck` as `absent` (there is no such moon task). The shared workflow skips a draft pull request, so the call lists `ready_for_review` among its `pull_request` types. `test-e2e.yml` runs the network suite (`parallel.bats`, `series.bats`, `pnpm test-e2e-network`); it needs five secrets (RPC endpoints and an Etherscan key) that the repository does not hold, starts only by `workflow_dispatch` and stays disabled in the repository settings. The fork has no release workflow: publishing is by hand only, with `scripts/publish-fork.sh`. The repository holds four Actions secrets, two for the GitHub App of `stack-sync.yml` (`STACK_BOT_APP_ID`, `STACK_BOT_PRIVATE_KEY`) and two for the Renovate GitHub App (`RENOVATE_APP_ID`, `RENOVATE_APP_PRIVATE_KEY`). `stack-check.yml` (reusable `alxwlw/stack/.github/workflows/check.yml@v1`) runs on `pull_request` and on push to `main`. It does not run on merges into `dev`. `stack-sync.yml` starts by `workflow_dispatch` (its `version` input) and the sync bot opens the pull request with the new canon files; `pnpm exec stack sync` does the same by hand. `renovate.yml` (the canon file) runs daily and by hand, under the Renovate GitHub App; its repo-local config is `renovate.json5`. Every workflow of the fork has top-level `permissions: contents: read` and a `concurrency` group. Every job has a `timeout-minutes`, except a job that calls a reusable workflow (`uses:`), which cannot carry the key: `gates.yml`, `stack-check.yml`, `stack-sync.yml` and `renovate.yml` have such jobs, and the `guardrails` group of the canon exempts them. The fork's own jobs in `test.yml`, `test-e2e.yml` and `plan-gate.yml` do have the key. `plan-gate.yml` has two jobs, `unit` (the tests of the action's modules on `node:test`) and `anvil` (the example `examples/plan-gate` on anvil, the smoke of the MCP server `packages/mcp/scripts/smoke.mjs`, the seven scenarios of the action, and the check that a pull request has one comment with the marker); its triggers are those of `test.yml` and `anvil` has `pull-requests: write`.
- **Verification:** `.claude/verify.json` holds the `setup` command, the `workspace` gates (`moon exec --on-failure continue root:lint root:format`, `PROTO_TRUSTED_PATHS="$PWD" pnpm exec stack check`, `node --test 'scripts/check-*.test.mjs'`, `node --test '.github/actions/cannon-plan/*.test.mjs'` and `cite-check`; the variable trusts this checkout's `.prototools` for one command, otherwise proto ignores the pins and `stack check` reports its tools as unavailable) and, per project, a `build` and a `test` check. The projects are `@usecannon/builder`, `@usecannon/cli`, `@usecannon/registry`, `@usecannon/mcp` and `hardhat-cannon`. It is run with the harness `verify-task`. `hardhat-cannon` has no tests and is checked by `build` only; `lsp` is not checked (it has no TypeScript sources). `@usecannon/registry` is tested with `forge test`. Its `foundry.toml` has no remappings: the Solidity dependencies resolve through the `@synthetixio`, `@openzeppelin` and `forge-std` links in `packages/registry`, so the bytecode and its metadata hash match the former hardhat build, and `packages/registry/test/Bytecode.t.sol` pins `Proxy` and `OwnedUpgradable`. A remapping breaks that test. The bats e2e tests are not part of the `verify.json` gates: `local.bats` (`pnpm --filter @usecannon/cli run test-e2e-local`) runs in CI as the `e2e` job of `test.yml`, and the network suite (`test-e2e-network`) needs secrets.
- **Plan gate:** the composite action `.github/actions/cannon-plan` runs `cannon plan` as a CI gate (README: `.github/actions/cannon-plan/README.md`, with the table of outcomes; a template for a consumer: `examples/plan-gate/cannon-plan.yml`). The example `examples/plan-gate` is hermetic: it builds on a local anvil with a stub registry contract and needs no registry or IPFS. `examples/router-architecture` stays an e2e fixture on the outdated keys and is not moved to the gate. `cli-version` has no default until a release of `@alxwlw/cannon-cli` that has `cannon plan`; the owner publishes it, and a small PR then sets the default in `action.yml` and the version in the template.
- **Stack canon:** the fork follows `@alxwlw/canon` (`.stack.jsonc`, profile `contracts`, groups `peers`, `repo-rules` and `guardrails`). Deliberate departures from the canon are the `exceptions` of `.stack.jsonc`, each with a `reason`; findings in the upstream packages sit in `.stack-peers-baseline.json`, which only shrinks. `.repo-rules-baseline.json` caps the `max-lines` of nine fork-zone files, `examples/sample-hardhat-project/soljson-latest.js`, `packages/builder/src/{definition.ts,registry.ts,schemas.ts,abis/CannonRegistry.ts}`, `packages/cli/src/{index.ts,commands/config/index.ts}` and `packages/cli/src/commands/plan/{rows,walk}.test.ts`, and holds the suppression counts of the builder, cli, hardhat-cannon and registry packages and of one example contract (`examples/sample-hardhat-project/contracts/Library.sol`). A change may not grow a capped file: it splits the file first, or raises the entry with `pnpm exec stack repo-rules baseline --allow-grow` under an owner's ruling. A change that shrinks a file lowers its entry with `pnpm exec stack repo-rules baseline`, because a stale entry is red too. Formatting is oxfmt of the canon (`.oxfmtrc.jsonc` and `.editorconfig` verbatim: tabs, width 100) over the whole tree, JSON included, except `.sol` (prettier) and the paths of `.prettierignore` (the upstream packages, the submodules, the vendored solc, a JSON Lines file and the generated lsp schemas). The exception of `.oxlintrc.json` stays: its rules are the eslint rules carried over one for one. The mechanical reformat is listed in `.git-blame-ignore-revs` (`git config blame.ignoreRevsFile .git-blame-ignore-revs`), so a PR that contains it is merged with a merge commit, never squashed or rebased. The `max-lines` baseline was raised by the owner's ruling for that reformat, which grew five capped files and added the two test files. `guardrails` runs actionlint, shellcheck, gitleaks, hadolint, markdownlint and yamllint, and checks the workflow hygiene (`permissions`, `timeout-minutes`, `concurrency`). Their ignores are the repository's own files: `.markdownlintignore` and `.gitleaks.toml` (the five upstream packages; the exact values of the placeholder keys in the tests and examples, not their files) and `.shellcheckrc` (`shell=bash`, because the e2e scripts have no shebang). A suppression in a script carries its reason: `# shellcheck disable=SCxxxx # <reason>`. Locally `stack check` runs with `PROTO_TRUSTED_PATHS="$PWD"`; without it proto does not trust the checkout and the tools of proto (actionlint, shellcheck, gitleaks, hadolint) are `unavailable`. Verbatim files of the canon are not edited by hand: `pnpm exec stack check` compares them byte by byte, and `pnpm exec stack sync` rewrites them. `.sol` files are formatted by prettier 3 with `prettier-plugin-solidity` of major 1. Major 2 reformats `packages/registry/contracts/CannonRegistry.sol`, whose text is part of the metadata hash that `Bytecode.t.sol` pins, so an update of the plugin to 2.x is rejected. The canon's `.editorconfig` is verbatim and its `[*]` tabs also cover `.sol`, but `.sol` is formatted by prettier with 2 spaces (`.prettierrc`), and `format:check` is the authority for `.sol`; `.editorconfig` is not edited, and `Bytecode.t.sol` pins the registry bytes. solhint 6 keeps the rule set of 3.x: the new rules of `solhint:recommended` are turned off in `.solhint.json`, and a rule that 6 renamed (`contract-name-camelcase` is now `contract-name-capwords`) keeps its 3.x setting under the new name.
- **Safe deploy:** `docs/safe-deploy.md` holds the flow for steps signed by a Safe or a timelock: `cannon build` with an EOA key writes a `partial` record, `cannon plan --safe` lists the batches, and `cannon alter <ref> import-safe <plan.json>` imports the executed ones. The code is `packages/cli/src/commands/import-safe/` (the checks of the file, the log search, the slicing, the walk by nonce), `commands/import-step.ts` and the `import-safe` branch of `commands/alter.ts`; `import-safe/cycle.test.ts` proves the cycle on anvil. The message of a partial build (`partialBuildHint` in `commands/build.ts`) links the document by its GitHub URL, because users of the npm package have no tree.
- **Tasks:** GitHub issues of this repository (the roadmap is issue `#7`) and Plane, project OSS, module usecannon.
- **Public repository rule:** code, tests, fixtures, commit messages, PRs and issues must not name private consumers of the fork, their addresses, networks or RPC endpoints.

## Common Commands

### Development Setup

- `pnpm i` - Install all dependencies (`engines`: Node.js ≥22 and pnpm ≥9; CI Node pins: see "This fork"; `packageManager` names the pnpm)
- `pnpm build` - Build @usecannon/builder, @usecannon/cli, @usecannon/mcp and hardhat-cannon (lsp is not built)
- `pnpm build:website` - Build website and dependencies
- `pnpm watch` - Watch mode for builder and CLI packages
- `pnpm clean` - Clean all dist folders

### Testing and Quality

- `pnpm test` - Run the tests of the fork's packages (@usecannon/builder, @usecannon/cli, @usecannon/mcp, @usecannon/registry; lsp, skill and hardhat-cannon have none)
- `pnpm lint` - Run oxlint, solhint and the format check
- `pnpm lint:js` - Lint TypeScript/JavaScript files with oxlint (the eslint rules carried over, `--type-aware`)
- `pnpm lint:sol` - Lint Solidity files with solhint
- `pnpm format:check` / `pnpm format` - Check / write the formatting: oxfmt for the tree and prettier for `.sol`
- `pnpm lint:fix` - Run `oxlint --fix` and `pnpm format`
- `moon exec --on-failure continue root:lint root:format` runs what CI runs; `moon run root:test` runs `pnpm test` with a check of the Node major

### Package Management

- The fork's release is `scripts/publish-fork.sh` (see "This fork")

### CLI Development

- `cd ./packages/cli && pnpm start -- <package:version>` - Run development version of CLI
- `cd ./examples/sample-hardhat-project && pnpm hardhat cannon:build` - Test Hardhat plugin
- `cd ./packages/website && pnpm dev` - Run website locally

### Cannon CLI Usage

- `cannon --version` - Check CLI version
- `cannon build` - Build cannonfile locally (uses cannonfile.toml by default)
- `cannon build --keep-alive` - Build and keep node running for interaction
- `cannon run <package:version>` - Run a built package locally
- `cannon test` - Build cannonfile and run forge tests with deployment context
- `cannon fetch <ipfs-hash> [package:version]` - Fetch package data from IPFS (auto-detects package name)
- `cannon publish <package:version> --chain-id <id>` - Publish package to registry
- `cannon verify <package:version>` - Verify contracts on Etherscan
- `cannon inspect <package:version>` - Inspect package deployment data
- `cannon clean` - Clean local cannon data
- `cannon alter <ref> import-safe <plan.json>` - Import the steps that Safe batches and timelock operations of a `cannon plan --safe` run executed (flow: `docs/safe-deploy.md`)

### Package-specific Commands

Each package has its own scripts:

- CLI: `pnpm test`, `pnpm test-e2e`, `pnpm build`, `pnpm watch`
- Builder: `pnpm test`, `pnpm build:node`, `pnpm build:browser`, `pnpm watch`
- Website: `pnpm dev`, `pnpm build`, `pnpm test`, `pnpm e2e`

### Testing Individual Packages

- Navigate to specific package directory and run `pnpm test`
- For end-to-end tests in CLI: `pnpm test-e2e`
- For website e2e tests: `pnpm e2e` or `pnpm e2e:headless`

## Architecture

### Core Packages

- **@usecannon/builder** - Core engine that processes cannonfiles and builds chain data
- **@usecannon/cli** - Command-line interface providing cannon commands
- **@usecannon/mcp** - Read-only MCP server (five tools: plan, inspect, dry-run build, decode, trace); published as `@alxwlw/cannon-mcp`, not yet released. Guide: `packages/mcp/README.md`
- **hardhat-cannon** - Hardhat plugin wrapping CLI with project defaults
- **@usecannon/api** - Backend API for the website
- **@usecannon/website** - Next.js website at usecannon.com
- **@usecannon/registry** - Smart contracts for the package registry
- **@usecannon/repo** - IPFS hosting service backend
- **@usecannon/indexer** - Redis-based data processor for the website

### Key Concepts

- **Cannonfiles** (cannonfile.toml) - TOML configuration files defining deployment workflows with actions like `deploy`, `invoke`, `var`
- **Chain Builder Runtime** - Executes deployment steps against blockchain networks, handling dependencies automatically
- **Package Registry** - On-chain smart contract registry for published packages (OP Mainnet & Ethereum Mainnet)
- **IPFS Storage** - Decentralized storage for package artifacts, deployment data, and metadata
- **Templates** - Variable substitution system using `<%= %>` syntax for dynamic configuration
- **Actions** - Building blocks in cannonfiles: `deploy` (contracts), `invoke` (function calls), `var` (settings), etc.
- **Presets** - Different configurations of the same package (default is "main")
- **cannon-std** - Foundry library for accessing deployment data in tests via `vm.getAddress()`

### Cannonfile Syntax Changes

**IMPORTANT**: When creating new cannonfiles, use the modern syntax for both variables and action steps:

#### Variable Syntax

- **Deprecated `[setting.]` syntax**: `[setting.actual_setting_name]` where the section name itself was the setting
- **Current `[var.]` syntax**: `[var.section_label]` where the section name is just a label, and inside you define key-value pairs

Example of correct `[var.]` syntax:

```toml
[var.protocol_config]
min_deposit_amount = "100000000000000000000"
protocol_fee_percentage = "250"
admin_address = "0x1234..."
```

Variables are still referenced using the same template syntax: `<%= settings.min_deposit_amount %>`, `<%= settings.protocol_fee_percentage %>`, etc.

#### Action Step Syntax

The following action steps have been renamed (functionality remains identical):

- **`[contract.]` → `[deploy.]`**: Deploy smart contracts
- **`[provision.]` → `[clone.]`**: Clone/provision packages from the registry
- **`[import.]` → `[pull.]`**: Pull external package data

Example of modern action syntax:

```toml
[deploy.MyContract]
artifact = "MyContract"
args = ["<%= settings.admin_address %>"]

[clone.oracle_manager]
source = "oracle-manager:1.0.0"
target = "oracle-manager:1.0.0@main"

[pull.external_data]
source = "external-package:1.0.0"
```

### Workspace Structure

```text
packages/
├── builder/        # Core deployment engine
├── cli/           # Command-line interface
├── hardhat-cannon/ # Hardhat integration
├── api/           # Website backend
├── website/       # Frontend application
├── registry/      # Registry smart contracts
├── repo/          # IPFS service
├── indexer/       # Data processing
├── lsp/           # cannonfile JSON schema for an LSP (no server sources in this tree)
├── mcp/           # Read-only MCP server (stdio), five tools
├── skill/         # AI agent skill for Cannon
└── safe-app-backend/ # Collects Safe signatures ready for execution (replacement for safe-transaction-service)
examples/          # Sample projects and usage demos
```

## Code Standards

### Commit Conventions

- Follow ConventionalCommits format: `<type>(scope): <subject>`
- Types: `feat`, `fix`, `docs`, `style`, `refactor`, `test`, `chore`
- Scopes: `builder`, `cli`, `mcp`, `hardhat-cannon`, `api`, `website`, `registry`
- Breaking changes: Use `!` suffix (e.g., `feat!:`, `fix!:`)

### Code Style

- Google's TypeScript Style Guide for TypeScript code
- All features must be tested with unit tests
- Public APIs and CLI commands must be documented
- Use pnpm workspaces for package management

### Dependencies

- Main runtime: Node.js ≥22, pnpm ≥9 (`engines`; CI Node pins: see "This fork"; `packageManager` names the pnpm)
- Key libraries: viem (Ethereum), commander (CLI), Next.js (website)
- Testing: Jest for unit tests, Cypress for e2e tests
- Build tools: TypeScript, Rollup

## Cannon Workflow Overview

### Typical Development Flow

1. **Setup**: Install Foundry and Cannon CLI (`npm install -g @usecannon/cli`; the fork's package is `npm install -g @alxwlw/cannon-cli`, the binary is `cannon` either way)
2. **Create Project**: `forge init` + create `cannonfile.toml`
3. **Build**: `cannon build` compiles contracts and executes deployment locally
4. **Test**: `cannon test` runs forge tests with deployment context using cannon-std
5. **Deploy**: `cannon build --rpc-url <url> --private-key <key>` for live networks
6. **Publish**: `cannon publish <name:version> --chain-id <id>` to share with others
7. **Fetch**: `cannon fetch <ipfs-hash>` to download and use published packages

### Cannonfile Structure

```toml
name = "my-protocol"
version = "1.0.0"
description = "My protocol description"

[var.Settings]
initialValue = "42"

[deploy.MyContract]
artifact = "MyContract"
args = ["<%= settings.initialValue %>"]

[invoke.Initialize]
target = ["MyContract"]
func = "initialize"
args = []
```

### Common Patterns

- Use `settings.*` variables for configurable parameters
- Reference deployed contracts via `contracts.<name>.address`
- Access transaction data with `contracts.<name>.deployTxnHash`
- Chain actions using template interpolation for dependencies
- Add `privateSourceCode = true` to exclude source from published packages

### Fetching Packages

The `cannon fetch` command downloads package data from IPFS and stores it locally:

```bash
# Auto-detect package name from IPFS data (recommended)
cannon fetch ipfs://QmTK6qhaBAxwRTmFVejHyKyVeAzibxeWdJ1j3LXVj98eej --chain-id 1

# Or specify package name explicitly for validation
cannon fetch ipfs://QmTK6qhaBAxwRTmFVejHyKyVeAzibxeWdJ1j3LXVj98eej synthetix-omnibus:3.10.1 --chain-id 1

# Use the fetched package
cannon run synthetix-omnibus:3.10.1 --chain-id 1
```

**When to use `cannon fetch`:**

- Download published packages from IPFS to use locally
- Share package deployments across teams using IPFS hashes
- Access packages that aren't published to the on-chain registry
- Work with packages in development or testing environments

## Development Notes

- Use `pnpm` exclusively (enforced by preinstall hook)
- Packages use workspace protocol for internal dependencies
- Builder supports both Node.js and browser environments via Rollup
- CLI includes extensive e2e tests using Bats framework
- Website uses contentlayer for documentation processing
- Registry contracts support both Ethereum mainnet and Optimism
- Default chain ID for local development is 13370
- Cannon automatically manages action execution order based on dependencies
- Testing requires `forge install usecannon/cannon-std` for deployment context

<!-- BEGIN:stack - written by `stack sync`, edits here are overwritten -->

## Shared toolchain

This repository follows the canon `@alxwlw/canon`: `stack sync` writes its files and versions here, `stack check` reports
a difference. `exceptions` in `.stack.jsonc` lists what the repository holds back and why. Where the rest of this file
says otherwise, it wins over this section.

- **Versions.** The canon pins the tools in `.prototools` and shared packages in the `dev` catalog of
  `pnpm-workspace.yaml`, and in `libs` when `with` in `.stack.jsonc` names it. Do not raise these versions here: the next
  release of the canon does.
- **Dependencies.** Before adding a package, look for it in the catalogs of `pnpm-workspace.yaml` and refer to the entry
  that is there, `catalog:<name>`. In `dependencies` and `devDependencies` a range for a package that the canon pins
  fails `stack check`: declare the package as the finding says and run `stack sync`, which adds the entry.
- **Canon files.** `stack sync` overwrites `.prototools`, `.editorconfig`, `.oxfmtrc.jsonc` and the `stack-*` workflows,
  unless an exception holds them. Change them in the canon; if only this repository needs the change, add an exception
  with the reason.
- **Types.** Do not write `any`: take outside data as `unknown` and narrow it.
- **Promises.** Await every promise, or mark it with `void` when nobody waits for it.
- **Suppressions.** Fix the cause first. End a disable comment with `-- reason`.
- **Format.** Where the repository has a formatter and a lint fix, run them instead of laying out code by hand.
- **Before a commit.** Run the checks of the repository, then `pnpm exec stack check`.

<!-- END:stack -->
