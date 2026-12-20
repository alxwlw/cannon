# CLI Reference

## Debugging

If something is misbehaving, increase debugging verbosity:

```bash
# Using DEBUG environment variable (NodeJS debug module)
DEBUG=cannon:* cannon build

# Or using verbose flags (increasing verbosity)
cannon build -v    # basic verbosity
cannon build -vv   # more verbose
cannon build -vvv  # most verbose
```

## Build Command

```bash
cannon build [options]
```

Options:

- `--chain-id <id>` — Target chain ID (default: 13370, derived from `--rpc-url` if not specified)
- `--rpc-url <url>` — RPC endpoint URL
- `--private-key <key>` — Private key for deployment (or set `CANNON_PRIVATE_KEY` env var)
- `--impersonate <addresses>` — Impersonate specific addresses (comma-separated, recommended for dry-run)
- `--impersonate-all` — Impersonate all addresses (dry-run only)
- `--dry-run` — Simulate without sending transactions (always use before real deployments!)
- `--keep-alive` — Keep anvil running after build (useful with dry-run)
- `--port <port>` — Port for local anvil
- `--write-deployments <dir>` — Output directory for deployment files
- `--upgrade-from <ref>` — Upgrade from existing package (only if auto-detected package is wrong)

Note: If `cannon <package>` is run and the command isn't recognized, Cannon automatically executes `cannon run <package>`.

## Run Command

```bash
cannon run <package-reference> [options]
# Or simply:
cannon <package-reference>
```

Options:

- `--chain-id <id>` — Target chain ID (derived from `--rpc-url` if not specified)
- `--rpc-url <url>` — RPC endpoint URL
- `--private-key <key>` — Private key for transactions (or set `CANNON_PRIVATE_KEY` env var)
- `--impersonate <addresses>` — Impersonate specific addresses

Package reference: `<name>:<version>@<preset>` (preset is optional)

## Test Command

```bash
cannon test [options]
```

Designed to work with Foundry projects. Runs forge tests with Cannon deployment context.

Options:

- `--match-path <pattern>` — Match specific test files
- `--match-contract <pattern>` — Match specific contract tests
- `--chain-id <id>` — Chain ID for test context
- `--rpc-url <url>` — RPC endpoint for tests
- `--verbose` — Show detailed test output

See cannon-std documentation for testing patterns.

## Inspect Command

```bash
cannon inspect <package-reference> [options]
```

Options:

- `--chain-id <id>` — Chain ID
- `--out <format>` — Output format (json, yaml, toml, etc.)
- `--write-deployments <dir>` — Output directory for deployment files

Package reference: `<name>:<version>@<preset>`

## Plan Command

```bash
cannon plan <package-reference | cannonfile.toml> --rpc-url <url> [options]
```

Read-only: checks a deployed package against the live chain and, with `--cannonfile`, lists what the next build would
change; given the path of a cannonfile instead of a package, it checks the cannonfile without a record (see below). It
takes no key and makes no signer, not even from `CANNON_PRIVATE_KEY`; a cannonfile run signs only on the local fork,
with impersonated accounts; every check reads one block, fixed at the start.

Options:

- `--rpc-url <url>` — RPC endpoint of the chain to check (required)
- `--chain-id <id>` — Chain ID of the variant to check
- `--cannonfile <path>` — Cannonfile to compare with the deployed record: the steps a build would add, change or remove
- `--anchors <file>` — A cannonfile run only: JSON file of live addresses by context path, see below
- `--hints <file>` — Hints module (CommonJS, or ESM as `.mjs`), see below
- `--block <number>` — Block to read every check at (default: the latest block); not above the head
- `--depth <number>` — Levels of cloned packages to walk into (default: all); a clone past it is one `unchecked` row
- `--no-bytecode` — Skip the deployed bytecode checks
- `--out <dir>` — Also write `plan.json` and `plan.md` into this directory
- `--json` — Print the report as JSON instead of Markdown
- `--safe <address>` — Safe 1.3.0 or 1.4.1 that signs the steps without a `from`: adds the `safe` section, see "Safe
  batches" below (needs a package record and `--cannonfile`)
- `--safe-nonce <n>` — With `--safe`: the nonce of the first batch of that Safe (default: its `nonce()` at the checked
  block; not below it)
- `--safe-signatures <file>` — With `--safe`: collected signatures to check, see "Safe batches"
- `--safe-multisend <address>` — With `--safe`: `MultiSendCallOnly` to batch through instead of the canonical one
- `--timelock <address>` — With `--safe`: TimelockController that signs the steps without a `from` instead of the Safe.
  The Safe proposes `scheduleBatch` of each operation; `executeBatch` after the delay is proposed by a Safe that holds
  `EXECUTOR_ROLE`, or is a `cast send` line when that role is open; the plan shows the operation with its id, salt and
  state at the checked block
- `--timelock-salt <salt>` — With `--safe`: the salt (`0x` + 64 hex digits) of the timelock operation, instead of the
  one derived from its step names and their recorded transactions

Exit codes:

- `0` — nothing drifted and nothing is pending; `unchecked`, `skipped`, `error`, `unresolved` and `may-change` rows,
  and orphans that conflict with no declared step, keep 0
- `2` — a drift, an orphan whose effect explains a declared step's drift, or a step the cannonfile adds, changes or removes, or a step of the record's definition the record has no state
  for (`not-executed`: a partial build skipped it);
  with `--safe`, also a signature a batch refuses (`accepted: false`) or a signature under a hash no batch has
- `1` — the run failed: bad options, an RPC on another chain, a record, registry or block that cannot be read; or a read
  that failed on the RPC transport after retries (HTTP error, timeout, rate limit), a read of the live chain or one the
  fork of a cannonfile run made of it — the report is still printed and its summary counts the reads under
  `rpc:transport-error`; this takes precedence over `2`: exit 1 even when a drift or a pending change was found.
  With `--safe`, also a non-empty `safe.errors` (see "Safe batches"), with the same precedence

With `--cannonfile`, a step whose state cannot be computed (an artifact the record lacks, a module not deployed yet)
is judged by its config: configured otherwise than recorded (`depends` aside) it is `changed`, the same config below
an added, changed or not-executed step is `may-change`, and the same config with nothing upstream (a registry lookup that failed)
fails the run. A step of the record's definition that the record has no state for is listed as `not-executed`
(a partial build skipped it; the next build runs it), and so are its dependents without state.

What is checked:

- each `invoke` step: the getter derived from the setter by name and types (`setX(v)` → `getX()` or `x()`,
  `addToX(m)` → `m` in `getX()`), or a hint for that setter; a value the contract changed and announced in the last
  argument of a recorded event counts as in sync
- the deployed bytecode of `deploy`, `router` and `diamond` contracts against the recorded artifact (metadata stripped; a
  difference is tolerated only inside a zero `PUSH32` immutable slot of the artifact, or the artifact's
  `immutableReferences`; library links are compared with the record's `linkedLibraries`, a link the record lacks is
  masked and counted in the detail of an in-sync row)
- steps kept in the record but no longer in its definition (orphans), and the packages it cloned, up to `--depth`
- a pulled package is someone else's deployment: its `pull` step is one `unchecked` row, and it is not walked

Without a record (a cannonfile in place of the package):

- A positional argument that ends in `.toml` is a cannonfile. Its record is synthesized: the cannonfile is built from
  scratch on a local anvil fork of the chain at block B, the block every check reads, with every signer an impersonated
  account of the fork. Nothing is sent to the RPC: the fork only reads from it, and the blobs and the registry entries
  of the build stay in memory. The synthesized record is then checked like a record of the registry, every read on the
  live chain at block B.
- The artifacts come from the `out/` directory of the forge project around the cannonfile: run `forge build` first, the
  sources are not compiled. Settings (`key=value`) and the preset are not passed: the build takes the cannonfile's
  defaults.
- The JSON report has `mode: "recordless"`, its `package` is the `name:version@preset` of the cannonfile and `pending`
  is empty; the Markdown report says under its header that the cannonfile was built on a local fork of block B.
- `--cannonfile` with a cannonfile in place of the package is refused: there is no record to compare it with.
- A contract that `deploy` or `router` deploys with `create2` has the same address on the fork as on the live chain (a
  contract already there is kept, the build continues over it). Any other address is the fork's own, and a step that
  depends on one cannot be checked: its row is `unresolved`, with the reason in `detail`, and steps that depend on it
  (directly or through `var` and other steps) are `unresolved` with `depends on <step>: <reason>`. The reasons:
  - `did not run on the fork: <error>` — the step failed on the fork (a revert, a missing artifact, a dependency that
    did not complete); the build goes on, and the steps that do not depend on it are checked. A failure inside a cloned
    package is the failure of its root `clone.<label>` step: `did not run on the fork: <nested step>: <error>`. A clone
    that rebuilds a CREATE2 package already deployed on the chain collides at the CREATE2 address on the fork, so such
    a clone is `unresolved`, not checked.
  - `not CREATE2 and no anchor for contracts.<Name>, …` — a `deploy` or `router` step without `create2`, and a
    contract of it without an anchor.
  - `nested package built on the fork, no anchor for imports.<label>.contracts.<Name>, …` — a `clone` step whose nested
    package has a contract without an anchor. Nested packages are not walked without a record: with an anchor for each
    of their contracts the `clone` row is `unchecked` (`nested package: not walked without a record`).
  - `reads an event emitted on the fork` — an `invoke` with `var`, `extra` or `factory`: the step itself is checked,
    the steps that depend on it are `unresolved` with `depends on <invoke step>: reads an event emitted on the fork`.
- A step whose `chains` leave out the chain is not built and gets no row, as with a record. The steps that depend on it
  do not run on the fork either: they are `unresolved` with `did not run on the fork: dependency operation not
  completed: <step>`.
- `unresolved` does not change the exit code. Its rows are under their own `## Unresolved` section of the Markdown
  report. A read that the fork made of the RPC and that failed on the transport after retries is counted under
  `rpc:transport-error` and the run exits 1, as for a read of the live chain. A fork that cannot start (an RPC that
  refuses the fork's first reads) fails the run with exit 1 when the anvil start timeout (10 s) runs out.
- `--anchors <file>` is a JSON object of context paths to live addresses: `contracts.<Name>` for a contract of a root
  `deploy.<Name>` or `router.<Name>` step, `imports.<label>[.imports.<label>…].contracts.<Name>` for a contract of the
  nested package of `clone.<label>`. An anchor replaces the fork's address in the synthesized record before the
  checks, even for a `create2` contract. A value in all lower or all upper case is accepted without a checksum and
  returned checksummed; a mixed-case value must carry its EIP-55 checksum. The run is refused (exit 1) before the fork
  starts for a file that cannot be read, is not JSON or is not a JSON object (`anchors <file>: …`), and for a key of
  another shape, a value that is not an address or a mixed-case value with a wrong checksum (`anchors <file>: <key>:
  …`); after the build, for a key that no `deploy`, `router` or `clone` step of the cannonfile produces (`anchor
  <key>: …`). `--anchors` with a package reference is refused.

  ```json
  { "contracts.Proxy": "0x…", "imports.oracle.contracts.Oracle": "0x…" }
  ```

Safe batches (`--safe`):

- For a team that deploys through a Safe: with a package record and `--cannonfile`, the steps the cannonfile adds or
  changes are run over the record on a local anvil fork of the chain at block B (the fork is needed only with
  `--safe`), with `--safe` as the signer of every step without a `from`, and every transaction the run sends is
  recorded with its step. Consecutive transactions of one Safe are one batch; a transaction of another signer closes
  it, so the report is a sequence of stages: a batch of a Safe, the transactions of an EOA, the next batch.
- It is refused (exit 1) before anything is read: `--safe` without `--cannonfile`, `--safe` with a cannonfile in place
  of the package (every step would run, and the batch would be the whole deployment), `--safe-nonce`,
  `--safe-signatures`, `--safe-multisend`, `--timelock` or `--timelock-salt` without `--safe`, a `--safe`,
  `--safe-multisend` or `--timelock` that is not an address, a `--timelock-salt` that is not 32 bytes of hex, and
  `--safe-nonce` that is not a non-negative integer. Once the chain is read: an address that is not a Safe (no code
  or no `VERSION()`) or a Safe of another version than 1.3.0 or 1.4.1 (L2 variants included), and a `--safe-nonce`
  below the `nonce()` of the Safe at block B.
- A batch of one transaction is that call. A batch of several is a call of `MultiSendCallOnly` (canonical address of
  the Safe version; a 1.3.0 Safe has two, the one with code at block B is taken; `--safe-multisend` overrides it) with
  the calls packed back to back, each an operation 0 (CALL); the outer call is a DELEGATECALL, as in every Safe batch.
  The gas fields of the Safe transaction are 0, `gasToken` and `refundReceiver` are the zero address. The first batch
  of the `--safe` Safe has `--safe-nonce` or `nonce()` at B, the next ones +1; a Safe found by the `from` of a step
  always starts at its `nonce()` at B.
- Per batch the report has the nonce, the calls (`to`, `value`, `data`, the step, and the decoded `func` and `args` when
  the ABI of the target is in the record or the build), the whole Safe transaction, the domain hash, the message hash,
  the `safeTxHash` (checked against the Safe's own `getTransactionHash`: a difference is an error), the signatures,
  the owners that approved the hash on chain, and `confirmations` of `threshold`.
  Each call also has the `(address, topic0)` of the logs its send emitted on the fork (`logs`; `topic0` is null for an
  anonymous event), to match against the logs of the executed batch. The Markdown has one line to propose
  it, with a placeholder for the RPC URL (yours is never printed), and a pointer to `cast safe simulate` for a
  transaction already proposed:

  ```bash
  cast safe propose <safe> <to> --data <data> --value <value> --operation call|delegate-call --nonce <n> --rpc-url "$RPC_URL"
  ```

- `--safe-signatures <file>` is JSON: keys are `safeTxHash` values (any case), values an array of 65-byte signatures or
  one hex string with them concatenated. Each is checked against the Safe itself (`checkNSignatures`): ECDSA, `eth_sign`,
  `approveHash` approvals and contract (EIP-1271) signatures are told apart, whether the signer is an owner is shown,
  and one owner counts once toward `confirmations` however many signatures they gave. A file that is not valid fails
  the run, naming it. A signature under a hash no batch has (for example a signature for another nonce) is listed under
  `unknownSignatures`.
- Errors: a step that does not run on the fork (a revert, a Safe that is not an owner of its target, a step of an EOA
  on which a step of the Safe depends), a send the plan cannot attribute to a signer, a creation by a Safe (use
  `create2`), a `MultiSendCallOnly` without code, a hash that differs from the Safe's own. They are `safe.errors` (`step`
  and `detail`), listed at the top of the `## Safe` section (under the partial-record warning when there is one), and the run exits 1. A batch left out for such an error still takes its nonce, so a later batch of that Safe keeps its own nonce and executes only after the missing one.
- Fewer signatures than the threshold change nothing (only the `confirmations of threshold` line); a refused signature
  or an unknown one is exit 2. The summary counts `safe:batch` (top-level batches and the schedule and execute batches nested in timelock stages), `safe:timelock` (the timelock stages),
  `safe:error`, `safe:refused-signature` and `safe:unknown-signature` when they are not 0. The JSON report stays `version: 1`; without `--safe` it has no `safe` key.
- Timelock (`--timelock <address>`): a `from` of a step is recognised as a TimelockController by a probe at block B
  (`getMinDelay`, `PROPOSER_ROLE`, `EXECUTOR_ROLE`); `--timelock` names one for the steps without a `from`. Consecutive
  transactions of one timelock are one operation (`scheduleBatch`/`executeBatch` of its targets, values and payloads);
  a transaction of another signer closes it. Each operation is a stage with its calls, `minDelay`, `id` (checked
  against `hashOperationBatch` of the timelock), `salt`, `predecessor` (always 0), `delay` equal to `getMinDelay()`, and
  the state at block B: `unscheduled` gets a batch of the Safe that schedules it and then the execute step, `pending`
  and `ready` the execute step only, `done` an import hint (run `cannon alter <pkg> import-safe <plan.json of the run
  that planned it>` before the next build) and no batch. The salt is derived from the names of the steps and the
  hashes of their earlier transactions in the record, so it is the same in every run over the same record;
  `--timelock-salt` replaces it. The execute step is a `cast send` line (no key) when `EXECUTOR_ROLE` is open to
  anyone, otherwise a batch of the first Safe that holds the role (the `--safe` Safe, then the Safes found by `from`).
  Exit 1: an address given by `--timelock` that is not a timelock (checked after the chain is read), a `--safe` without
  `PROPOSER_ROLE`, nobody to execute, an `id` that differs from the timelock's own, a creation by a timelock, a
  timelock step that reverts on the fork, a `--timelock-salt` when the plan has two or more timelock operations (it applies
  to one; with none it is ignored). A signature under the `safeTxHash` of a schedule or execute batch is checked
  like one under a top-level batch.
- A record written by a partial build (`partial` status) may already have had a batch of these steps executed: the
  `## Safe` section then starts with a warning, and `safe.partialRecord` is true. Run `cannon alter <pkg> import-safe
  <plan.json of that run>` first, otherwise the batch executes a second time.
- Cannon only reports: nothing is signed or sent, there is no key, the live RPC receives reads only, and the signer
  accounts are impersonated on the local fork alone.

### CI gate

The composite action `.github/actions/cannon-plan` of the fork (`uses: alxwlw/cannon/.github/actions/cannon-plan@<commit sha>`)
runs `cannon plan` in a workflow, writes the report to the job summary and one pull request comment, and fails the job by `fail-on`.

- `fail-on: drift` (the default) fails on a drift and on an error, and passes a `pending` run (exit `2` with only steps the cannonfile adds, changes or removes, or the record did not execute); `fail-on: any` fails on a pending run too.
- Outcomes: `in-sync` (exit `0`), `pending`, `drift` (exit `2` with a drift, a conflicting orphan, a refused or unknown Safe signature, or no named reason), `error` (exit `1`, any other code, or `0` or `2` without a readable plan report; a flaky RPC is an `error`, not a drift) and `skipped` (empty `rpc-url` in a pull request from a fork).
- `cli-version` is an exact version of `@alxwlw/cannon-cli` and has no default; `plan` is in `3.0.0` and in `2.26.1-nonce.5`, not in older versions. `cli-command` runs a CLI built from a checkout instead.
- Inputs, outputs, the table of outcomes and the limits: `.github/actions/cannon-plan/README.md`; a runnable example on anvil: `examples/plan-gate`.

### Hints module

```js
// hints.cjs
module.exports = {
	// keyed by setter function name; return null and the automatic rule runs
	checks: {
		async setThreshold({ step, setter, args, address, abi, events, read }) {
			// args are ABI-decoded: bigint, checksummed address, boolean, tuple object
			const live = await read(address, 'function threshold() view returns (uint256)', []);
			return {
				status: live === args[0] ? 'in-sync' : 'drift',
				getter: 'threshold',
				expected: args[0],
				actual: live,
				slot: { address, getter: 'threshold', keys: '[]' },
			};
		},
	},
	// steps never checked: names or RegExps
	skip: ['invoke.initialize', /^invoke\.legacy/],
	// each sees the walked rows, linked as the report will have them (`superseded`, `explainedBy`,
	// `orphan.conflicting`, the `(enumeration)` rows of lists; their `order` may differ in the report), and the same
	// pinned `read`, and returns more report rows
	enumerations: [
		async ({ results, read }) => [
			{
				step: 'enum.members',
				status: 'drift',
				check: {
					rule: 'enum:members',
					getter: 'getMembers',
					expected: ['0x…'],
					actual: ['0x…', '0x…'],
				},
				detail: 'members on chain not declared: 0x…',
			},
		],
	],
};
```

- `expected` and `actual` are kept in one shape: a bigint becomes its decimal string, a 20-byte hex string is
  checksummed, any other hex string is lower case, arrays and plain objects element by element.
- `slot.keys` is a string that must identify exactly one value (for example the JSON of the key arguments): rows of one
  slot are linked in build order (the rows of a cloned package stand at its `clone` step), so a drift that a later step
  overwrote is superseded; an orphan explains a drift when its own check finds its value live on the same slot
  (`in-sync`; in a list slot, for the same member), and the values of the rows are not compared for it.
- Rows an enumeration returns do not take part in this linking: they neither supersede a declared step's drift nor
  explain one, and a declared drift on their slot stays `drift`.
- A check that throws, or returns anything but a falsy value (`null`, `undefined`: the automatic rule runs) or an
  outcome of that shape (`status` is `in-sync`, `drift` or `error`, `getter` a string, `slot` — a falsy one counts as
  none — with string `address`, `getter` and `keys`), makes its row `error`; an enumeration that throws, or returns anything but an array of rows, is
  one `(enumeration <i>)` row with status `error`. A value in an outcome or a row that cannot be put in report form
  (for example a cyclic object) makes the row of that step, orphan or enumeration `error` with the detail
  `report form: <reason>`; the rest of the report stands.
- A row an enumeration returns has `step` (a string) and `status` (`in-sync`, `drift`, `unchecked` or `error`), and
  may have `pkg` (a string; the checked package by default), `target` (`{ name, address }`), `call` (`{ func, args }`,
  `args` an array), `check` (`{ rule, getter, expected, actual }`, `rule` and `getter` strings), `slot` (`{ address,
  getter, keys }`, all strings) and `detail` (a string). A falsy optional field (`null`, `undefined`, `false`, `''`)
  counts as absent. The command sets `kind` (always `enumeration`) and `order`; any other key (`kind`, `order`,
  `orphan`, `explainedBy`, unknown ones) is dropped. Addresses and values are in the same form as a check's: the
  addresses of `target` and `slot`, the values of `check` and the values of `call.args` are checksummed or
  lower-cased as above, a bigint in `call.args` is its decimal string.
- If any row has another shape, the whole enumeration becomes one `(enumeration <i>)` row with status `error` and the
  detail `row <j> is not a report row: <reason>` (for example `step must be a string`); its other rows are not in the
  report, the other enumerations and the report stand.

## Publish Command

```bash
cannon publish [options]
```

Options:

- `--chain-id <id>` — Target chain ID (default: mainnet or optimism)
- `--rpc-url <url>` — RPC endpoint (if not specified, will be requested via stdin)
- `--private-key <key>` — Private key with publish permissions (or set `CANNON_PRIVATE_KEY` env var)

Note: There is a fee each time a package is published (currently 0.0025 ETH). Cannon provides an IPFS service included in the publishing fee.

## Clean Command

```bash
cannon clean [options]
```

Options:

- `--no-confirm` — Skip confirmation prompt
- `--ipfs` — Delete only unreferenced IPFS packages

## Verify Command

```bash
cannon verify [options]
```

Options:

- `--chain-id <id>` — Target chain ID
- `--rpc-url <url>` — RPC endpoint
- `--etherscan-api-key <key>` — Etherscan API key
- `--service <name>` — Verification service: `etherscan`, `sourcify`, or `all` (verifies to both)

## Fetch Command

```bash
cannon fetch <package-reference> [options]
```

Options:

- `--chain-id <id>` — Target chain ID
- `--output-dir <dir>` — Output directory

## Interact Command

```bash
cannon interact <package-reference> [options]
```

Options:

- `--chain-id <id>` — Target chain ID
- `--rpc-url <url>` — RPC endpoint
- `--contract <name>` — Target contract name

## Trace Command

```bash
cannon trace <tx-hash> [options]
```

Options:

- `--chain-id <id>` — Target chain ID
- `--rpc-url <url>` — RPC endpoint
- `--verbose` — Show detailed trace

## Decode Command

```bash
cannon decode <package-reference> <hex-data> [options]
```

Options:

- `--chain-id <id>` — Target chain ID

Decodes function calls, events, and errors using package ABIs.

## Alter Command

Modify existing Cannon packages outside the regular build process.

```bash
cannon alter <package-reference> <subcommand> [options]
```

Subcommands:

- `import <step-type> <step-name> <tx-hash>` — Import existing deployment/transaction
- `set-contract-address <step-name> <address>` — Update contract address
- `mark-complete <step-name>` — Mark step as complete
- `mark-incomplete <step-name>` — Mark step as incomplete
- `set-url <url>` — Update deployment URL reference
- `set-misc <url>` — Update miscellaneous data URL
- `clean-unused` — Remove unused deployment states
- `import-safe <plan.json>` — Import the steps that Safe batches and timelock operations of a `cannon plan --safe` run
  executed on chain. It reads the chain, sends nothing and takes no key; it does not set `complete` (the next
  `cannon build` does). It prints `imported:`, `not executed:` and `skipped:` lines; exit 1 when a batch failed on
  chain, its logs do not match the plan file, a step cannot be imported or the file does not hold together (wrong
  chain or package, a hash that does not recompute). Flow and checks: `docs/safe-deploy.md` of the fork
  (https://github.com/alxwlw/cannon/blob/dev/docs/safe-deploy.md)

Options:

- `--chain-id <id>` — Target chain ID

## Publishers Command

Manage additional publishers for a package.

```bash
cannon publishers <package-reference> [options]
```

Options:

- `--chain-id <id>` — Target chain ID (must be mainnet)
- `--rpc-url <url>` — RPC endpoint
- `--private-key <key>` — Owner's private key

Note: Additional publishers must be set on mainnet when publishing to Optimism.

## Register Command

Register a new package name on the registry.

```bash
cannon register <package-name> [options]
```

Options:

- `--chain-id <id>` — Target chain ID (mainnet only)
- `--rpc-url <url>` — RPC endpoint
- `--private-key <key>` — Private key

## Environment Variables

- `CANNON_PRIVATE_KEY` — Private key for deployments/publishing
- `CANNON_DIRECTORY` — Override default storage directory (default: `~/.local/share/cannon/`)
