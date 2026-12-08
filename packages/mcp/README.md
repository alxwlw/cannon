# Cannon MCP server

A stdio [MCP](https://modelcontextprotocol.io) server for Cannon. It registers five read-only tools and nothing else: an agent that
is connected to it cannot deploy, publish or sign, because the commands that do so are not registered. In the workspace the package is
`@usecannon/mcp`; the fork publishes it as `@alxwlw/cannon-mcp` (binary `cannon-mcp`), like `@alxwlw/cannon-builder` and
`@alxwlw/cannon-cli`.

The server does not run the commands in its own process. Each call starts `node <cli>/bin/cannon.js …` as a child process and returns
its stdout as text, because the spinner and the logs of the CLI write to stdout and would break the stdio transport.

## Tools

Every input is a strict schema: a field that is not listed (`privateKey`, `dryRun`, …) is rejected before a process is started. No free
string (package reference, cannonfile path, setting, hex data) may start with `-`, so an argument cannot turn into a flag. The server
puts its own flags after the positional arguments and before the flags that come from the input; the input cannot remove or change them.

| Tool                   | CLI command                             | Input                                                                                                       | Flags set by the server                                    |
| ---------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `cannon_plan`          | `cannon plan <packageRef>`              | `packageRef`; optional `chainId`, `rpcUrl`, `cannonfile`, `block`, `depth`                                  | `--json --rpc-url <rpc>`                                   |
| `cannon_inspect`       | `cannon inspect <packageRef>`           | `packageRef`; optional `chainId`, `sources`; `out` (`deploy-json` by default, `misc-json`, `artifact-json`) | `--out <out>`; no RPC                                      |
| `cannon_build_dry_run` | `cannon build <cannonfile> <settings…>` | `cannonfile`; optional `settings` (`name=value`), `chainId`, `rpcUrl`, `upgradeFrom`                        | `--dry-run --impersonate-all --rpc-url <rpc>`              |
| `cannon_decode`        | `cannon decode <packageRef> <data>`     | `packageRef`, `data`, `chainId`; optional `rpcUrl`                                                          | `--json --chain-id <id>`; `--rpc-url` only when one is set |
| `cannon_trace`         | `cannon trace <packageRef> <data>`      | `packageRef`, `data`, `chainId`; optional `rpcUrl`, `from`, `to`, `value`, `blockNumber`                    | `--json --chain-id <id> --rpc-url <rpc>`                   |

The input fields map to flags like this: `chainId` to `--chain-id`, `cannonfile` to `--cannonfile` (`cannon_plan`), `block` to `--block`,
`depth` to `--depth`, `sources` to `--sources`, `upgradeFrom` to `--upgrade-from`, `blockNumber` to `--block-number`, and `from`, `to` and
`value` to the flags of the same name. `data` is hex of even length (`0x` is optional), an address is `0x` and 40 hex digits, `value` is a
decimal string of wei, and a setting is `name=value` with a name of letters, digits and `_`. `cannon_decode` and `cannon_trace` need `chainId`: without
it the CLI would ask for the chain on a prompt, and the child has no stdin.

An RPC is required by `cannon_plan`, `cannon_build_dry_run` and `cannon_trace`, optional for `cannon_decode`. `cannon_inspect` takes no RPC: the server passes it no `--rpc-url`, but the CLI still reads
`CANNON_RPC_URL` and `CANNON_PROVIDER_URL` from the environment it inherits. The RPC is the `rpcUrl` of the input or, when that is left out, `CANNON_RPC_URL` of the server. A tool that needs one and has
none answers with an error and starts no process.

## What is not open

These are not registered, and no input reaches them: `build` without `--dry-run`, `publish`, `unpublish`, `register`, `publishers`,
`interact`, `pin`, `verify`, `alter`, `prune`, `clean`, `setup`, `fetch`, `plugin`, `run` and `test`. Of the flags of the five commands,
these are not open either: `--hints` (a hints module is arbitrary JavaScript), `--out` of `plan` and `--write-deployments` of `inspect`
(they write files), `--safe*`, `--anchors`, `--private-key`, `--keep-alive`, `--wipe`, `--write-script`, `--skip-compile` and
`--impersonate <addresses>`.

## Run it

From npm (the package ships with the first release of the fork after this version; until then use a checkout):

```bash
npx -y @alxwlw/cannon-mcp@nonce
```

From a checkout of the fork, after `pnpm i`:

```bash
pnpm build
node packages/mcp/bin/cannon-mcp.js
```

### Claude Code

```bash
claude mcp add cannon -e CANNON_RPC_URL=<url> -- npx -y @alxwlw/cannon-mcp@nonce
```

A long `cannon_build_dry_run` or `cannon_trace` needs a larger tool timeout in the environment of Claude Code: set MCP_TOOL_TIMEOUT (in
milliseconds) before you start it.

### Other clients

Any client that starts a stdio server takes the same command in its mcpServers block:

```json
{
	"mcpServers": {
		"cannon": {
			"command": "npx",
			"args": ["-y", "@alxwlw/cannon-mcp@nonce"],
			"env": { "CANNON_RPC_URL": "https://rpc.example" }
		}
	}
}
```

## Environment

| Variable                                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CANNON_RPC_URL`                                           | The default RPC when a call has no `rpcUrl`. It follows the same rule as the input: an `http(s)://` or `ws(s)://` URL, otherwise a tool that takes an RPC fails with `CANNON_RPC_URL is not an http(s) or ws(s) url` (`cannon_inspect` does not check it, but the CLI reads it). An empty value counts as unset. Putting the URL here keeps the key of the RPC out of the conversation. |
| `CANNON_MCP_TIMEOUT_MS`                                    | Time limit of one command, `600000` (ten minutes) by default. A value that is not a positive integer up to `2147483647` falls back to the default.                                                                                                                                                                                                                                      |
| `CANNON_MCP_CLI`                                           | The JS entry of another CLI to run, resolved against the working directory of the server; by default the CLI of this workspace (after publishing, `@alxwlw/cannon-cli`).                                                                                                                                                                                                                |
| `CANNON_DIRECTORY`, `CANNON_REGISTRY_*`, `CANNON_IPFS_URL` | Passed to the CLI as they are.                                                                                                                                                                                                                                                                                                                                                          |

The child gets a copy of the server's environment without every variable whose name contains `PRIVATE_KEY` (any case), and with
`NO_COLOR=1` and `FORCE_COLOR=0`. The CLI still reads a `privateKey` from `<CANNON_DIRECTORY>/settings.json`, or from `CANNON_SETTINGS` (JSON text in the environment, which
the server passes on too), but none of the five tools signs anything.

These URLs are masked as `<rpc-url>` in every answer text, including a fragment of one that the output limit cut off at the end of the
text: the `rpcUrl` of the input, and every URL the CLI can resolve by itself, which the server collects once at start. The sources are
the variables `CANNON_PROVIDER_URL`, `CANNON_RPC_URL`, `CANNON_REGISTRY_RPC_URL`, `CANNON_IPFS_URL`, `CANNON_WRITE_IPFS_URL` and
`CANNON_PUBLISH_IPFS_URL` (a comma list is split), and the fields `providerUrl`, `rpcUrl`, `ipfsUrl`, `writeIpfsUrl`, `publishIpfsUrl`
and every `rpcUrl` of `registries` in `CANNON_SETTINGS` or, when that is not set, in `<CANNON_DIRECTORY>/settings.json` (by default
`~/.local/share/cannon/settings.json`). Only values that look like URLs (`scheme://`) count, so `frame` and `direct` are skipped, and a
missing or unreadable file adds nothing. Other URLs, such as a public link in an answer, are not masked, and neither is a URL that the
CLI takes from a source not listed here.

## Answers

On success the answer is the stdout of the command as text, without ANSI escape sequences. Exit code 2 of `cannon_plan` (drift or pending
changes) is a report, not a failure: the answer is not an error, and its first text block is `cannon plan exited with 2: drift or pending changes`.

Any other failure is an error answer. Its first line is the reason, and the reason is one of:

- `cannon <command> exited with <code>`
- `cannon <command> was killed by <signal>`
- `cannon <command> timed out after <ms> ms`
- `cannon <command> was cancelled`
- `cannon <command> printed more than <bytes> bytes and was stopped`
- `cannon <command> failed to start`

After the reason come the last 8000 characters of stderr and the last 4000 characters of stdout. A command may print at most 4 MiB
(`4194304` bytes) on each of stdout and stderr, and is stopped when it prints more.

## Limits

- `cannon_decode` and `cannon_trace` print status lines before the JSON, and the server returns the stdout as it is, so the answer is
  not pure JSON.
- `cannon_build_dry_run` runs `forge build`, which writes `out/` and `cache/` of the project. It also puts the deploy, misc and metadata
  blobs in `CANNON_DIRECTORY` (they are addressed by content). It writes no tags: they stay in memory.
- `cannon trace` by transaction hash crashes on a local anvil, a bug of the CLI ([alxwlw/cannon#41](https://github.com/alxwlw/cannon/issues/41)).
  Tracing by calldata with `to` works.
- Commands run one at a time. A second call waits for the first.
- A timeout, a cancel by the client, the output limit and a shutdown of the server kill the whole process group of the command, so an anvil
  started by `cannon` dies with it. The server quits on end of stdin, on the close of the transport and on `SIGINT`, `SIGTERM` and
  `SIGHUP`. A `SIGKILL` of the server itself cannot be handled and leaves a running `cannon` and its anvil alive.
- POSIX only (Linux, macOS): the process groups need it. Windows is not supported.

## Test

```bash
pnpm --filter @usecannon/mcp test
```

The smoke test `packages/mcp/scripts/smoke.mjs` starts the server over stdio and calls all five tools on the example
[`examples/plan-gate`](../../examples/plan-gate), built on a local anvil. The recipe for the anvil and the build is in the README of that
example; run the script from `examples/plan-gate` with `CANNON_RPC_URL` set:

```bash
CANNON_RPC_URL=http://127.0.0.1:8545 node ../../packages/mcp/scripts/smoke.mjs
```

CI runs it as the step `MCP smoke` of the job `anvil` in `.github/workflows/plan-gate.yml`.
