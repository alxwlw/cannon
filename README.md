# Cannon

Cannon is a DevOps tool for EVM chains. It's a tool for testing, deploying, and publishing of smart contracts.

This is the monorepo for Cannon. If you're just interested in using the project, [visit the website](https://usecannon.com/learn).

**⚠️ Cannon is under active development. While the interface and functionality are generally stable, use the tool with caution when conducting high-risk deployments.**

For more information, please see documentation in the modules listed below:

- [`api`](packages/api): Backend for the website.
- [`cli`](packages/cli): The command-line interface. Run `npx @alxwlw/cannon-cli --help` for usage information.
- [`builder`](packages/builder): Builds chain data from cannonfiles. (This is used by the CLI.)
- [`hardhat-cannon`](packages/hardhat-cannon): Code for the Hardhat plug-in, which wraps the CLI functionality with defaults pulled from a Hardhat project configuration.
- [`indexer`](packages/indexer): Processes all data for cannon into a Redis database. Used on the website.
- [`mcp`](packages/mcp): A read-only MCP server (stdio) with five tools: plan, inspect, dry-run build, decode and trace.
- [`registry`](packages/registry): The smart contract for the package registry.
- [`repo`](packages/repo): Backend for our homegrown IPFS hosting service.
- [`website`](packages/website): The website, hosted at https://usecannon.com.

Usage Examples:

- [`router-architecture`](examples/router-architecture): Project demonstrating how to setup an upgradable [Router Architecture](https://www.npmjs.com/package/@synthetixio/router).
- [`sample-hardhat-project`](examples/sample-hardhat-project): Hardhat project that demonstrates the core functionality of the `hardhat-cannon` module
- [`sample-foundry-project`](examples/sample-hardhat-project): Foundry project that demonstrates the core functionality of the `cli` module

Cannon is 100% open-source, from the dev tooling to our hosted infrastructure.

## Development

Community contributions to Cannon are greatly appreciated. Please open pull requests, issues, and discussions in the GitHub repository.

To load a development version of Cannon, first start by making sure you have the correct node and [pnpm](https://pnpm.io/installation) versions installed.

Then, install the dependencies from the root directory:

```bash
pnpm i
```

After making changes, rebuild the project:

```bash
pnpm build
```

Use the development version of the CLI:

```bash
cd ./packages/cli && pnpm start -- <package:version>
```

Test changes to the Hardhat plug-in in the sample project:

```bash
cd ./examples/sample-hardhat-project && pnpm hardhat cannon:build
```

Preview updates to the website

```bash
cd ./packages/website && pnpm dev
```

### Contribution Guidelines

See [CONTRIBUTING.md](./CONTRIBUTING.md)

### Publishing

The fork publishes `@alxwlw/cannon-builder`, `@alxwlw/cannon-cli` and `@alxwlw/cannon-mcp` under one version of their own. The first one is `3.0.0`: the numbers up to `2.26.1` belong to `usecannon/cannon`, and `2.26.1-nonce.N` were the fork's releases before it.

1. A change a user will notice ships with a changeset in the same pull request: `pnpm changeset --patch @usecannon/cli -m 'What changed.'` (or `--minor`, `--major`). Changesets names the packages as the workspace does.
2. `pnpm run release:version` in a branch turns the waiting changesets into the next version and the changelogs of the three packages.
3. After that pull request merges, the repository owner runs `scripts/publish-fork.sh` from the merged commit (`DRY_RUN=1` packs and publishes nothing). It publishes the version of the manifests under the dist-tag `latest`.

`changeset publish` is not used: the script renames the packages on the way to npm. The `pack` job of the `Test` workflow runs the script in a dry run on every pull request and checks the packed tarballs. The other workspace packages are not published by the fork.

## License

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)

This project is licensed under the terms of the GNU General Public License v3.0.

Copyright (C) 2024 Taihou Technologies
