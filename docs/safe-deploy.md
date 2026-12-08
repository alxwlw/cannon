# Deploying through a Safe

This is the flow of the `@alxwlw/cannon-cli` fork for steps that a Safe or a TimelockController signs. It uses
`cannon plan --safe`, a tool of your own for proposing, signing and executing, and `cannon alter … import-safe`.
Cannon never talks to the Safe Transaction Service and never holds a key for the Safe: it reads the chain and
writes the package record.

Examples use `my-protocol:1.0.0`, `0x…` for addresses, and shell variables for everything secret.

## When

A step signed by a Safe or by a timelock cannot run in a `cannon build` that holds only an EOA key. The build
reports `signer not provided` for that step, skips it together with the steps that depend on it, and executes
the rest. The package record it writes has status `partial`. The steps that were skipped have no `state` in the
record.

The partial-build message of `cannon build` points here.

## The flow

1. Build with the EOA key. The EOA steps execute and the record is `partial`.

   ```bash
   cannon build cannonfile.toml --rpc-url "$RPC_URL" --private-key "$PRIVATE_KEY"
   ```

2. Plan the skipped steps. `plan` runs them on a local anvil fork of the chain at one block, B, with the Safe as
   signer of every step without a `from`, and writes the batches to a JSON plan file and a Markdown plan report
   in the `--out` directory. It sends nothing.

   ```bash
   OUT=plan
   cannon plan my-protocol:1.0.0@main --cannonfile cannonfile.toml --rpc-url "$RPC_URL" \
     --safe 0x… [--timelock 0x…] --out "$OUT"
   ```

3. Propose, sign and execute each batch of the plan report, in nonce order. The report prints a `cast safe propose`
   line per batch. Proposing, signing and executing are yours: `cast safe propose`, `cast safe sign` and
   `cast safe execute`, or Safe{Wallet}.
4. Import what was executed, before the next `plan` and before the next build:

   ```bash
   cannon alter my-protocol:1.0.0@main import-safe "$OUT/plan.json" --rpc-url "$RPC_URL"
   ```

5. Run `cannon build` with the EOA key again. It executes the EOA steps that waited for the batch. If steps of a
   Safe or timelock remain, go back to step 2. A build with no skipped step writes status `complete`.

`import-safe` never starts a build and never sets `complete`: the next `cannon build` does.

## Timelock operations

Consecutive transactions of a timelock make one operation: its `targets`, `values` and `payloads` in the order
sent. A transaction of another signer ends it. The operation has a schedule step and an execute step, with a wait between
them, so it takes two runs of `plan`:

1. `plan` shows a batch of the Safe that calls `scheduleBatch(targets, values, payloads, predecessor, salt, delay)`.
   The Safe needs `PROPOSER_ROLE` on the timelock. Propose, sign and execute it. Import it too if you wish; a
   `scheduleBatch` closes no step, so the import prints `executed: the schedule batch …, nothing to import`.
2. Wait for `minDelay` (`getMinDelay()` of the timelock at B). A `plan` run now shows the operation as pending
   with its ready time (`getTimestamp(id)`), and then as ready.
3. `executeBatch(targets, values, payloads, predecessor, salt)` runs it. When `EXECUTOR_ROLE` is open to
   everyone (`hasRole(EXECUTOR_ROLE, address(0))`), the plan report prints a `cast send <timelock> "executeBatch(…)" …
   --rpc-url "$RPC_URL"` line that needs no key of the Safe, only the signer flags you add. Otherwise it is a
   batch of a Safe that holds `EXECUTOR_ROLE`.
4. Run `import-safe` with the plan file of the run that planned the operation.

How `plan` fixes the parameters of an operation:

- `predecessor` is always `0x00…00`.
- `delay` is `getMinDelay()` at B. There is no flag for it.
- `salt` is
  `keccak256(abi.encode(string[] steps, bytes32[][] hashes))`. `steps` are the distinct step names of the
  operation in order of first appearance. `hashes[i]` holds the hashes of the earlier transactions of step `i` in
  the record read before the fork build: the `hash` of `artifacts.txns` and the `deployTxnHash` of
  `artifacts.contracts`, top level only, 32-byte hex values only, lower-cased, deduplicated and sorted
  ascending. A step without `state` gives an empty list. The salt is the same in the run before `scheduleBatch`
  and in the run after the delay, because the record of those steps does not change between them. A repeat of
  the same operation later has other earlier hashes, so it gets another salt; OpenZeppelin refuses a
  `scheduleBatch` of an id that was ever scheduled.
- `--timelock-salt <bytes32>` replaces the salt of the operation. It applies to one operation; with two or more
  in the plan the run exits 1.
- The id is `keccak256(abi.encode(targets, values, payloads, predecessor, salt))`, and `plan` checks it against
  `hashOperationBatch(…)` of the timelock itself. A timelock that fails the check is refused (exit 1).

`--timelock` and `--timelock-salt` need `--safe`. The address of `--timelock` must pass the probe of a timelock
(`getMinDelay`, `PROPOSER_ROLE`, `EXECUTOR_ROLE`).

## The window before the import

The hash of a Safe batch includes the Safe nonce. Once a batch executes, the nonce of the Safe is already
higher, so a `plan` run before the import shows the same calls as a new batch with the next nonce. If you
propose and execute that batch, the calls execute a second time.

When the record is `partial`, the plan report therefore starts its Safe section with a warning, and the plan file has
`safe.partialRecord: true`. After you execute a batch, run `import-safe` first, then plan again.

A timelock operation has no such window: its id depends on the content only, and `plan` shows an executed
operation as `done`.

## What `import-safe` checks

`cannon alter <ref> import-safe <plan.json>` takes exactly one argument, the path of the plan file. It works
on the root package (`--subpkg` is an error). It does not send transactions and takes no key. It exits 0 or 1.

- **The file.** The `chainId` and the package of the plan file must equal the chain of the command and the package
  reference; the format `version` must be 1; the file must have a `safe` section. The `safeTxHash` of every batch
  is recomputed from its transaction fields, the `multiSend` data from its calls, the id of every timelock
  operation from its calls, salt and predecessor, and the `schedule` and `execute` batches of an operation must
  schedule and execute exactly that operation. Any mismatch is an error and the record stays unchanged.
- **The search.** From block B of the file to the head, `eth_getLogs` in windows of 10,000 blocks, upwards,
  stopping at the first match. A Safe batch is found by `ExecutionSuccess` or `ExecutionFailure` with its
  `safeTxHash` (the hash is read from the topic or from the data, which depends on the Safe version). A timelock
  operation is found by `CallExecuted` with its id, whoever executed it.
- **The order.** The batches of one Safe go by nonce. The first batch that is not found stops that Safe: it and
  the later batches of the Safe print `not executed: …` and `skipped: …` lines, and the exit code stays 0. A
  batch that executed but failed (`ExecutionFailure`) is an error, exit 1: the nonce is used, the calls did not
  run, and the later batches of that Safe stop too.
- **The logs of the file.** An executed Safe batch whose calls lack `logs` in the plan file is an error for that
  batch, after the search: the file was written by a cannon without `import-safe`, so run `cannon plan` again.
  The later batches of that Safe stop, the other units are still imported and written, and the exit code is 1.
  The calls of a timelock operation are not checked for `logs`.
- **The logs.** The logs of the receipt, without the events of the Safe itself, must match the sequence of
  `(address, topic0)` of the calls in the plan file, and are cut per call by their count. For a timelock operation
  the logs are cut by `CallExecuted(id, i)`: call `i` owns the logs after `CallExecuted(i-1)` and before
  `CallExecuted(i)`. A mismatch means the chain differs from the plan; that unit is an error, exit 1.
- **The steps.** Only `deploy` and `invoke` steps (and the older `contract` and `call`) can be imported. A
  `deploy` needs its artifact in the misc data of the record. A `deploy` through CREATE2 needs code at the
  derived address. A unit that fails a check imports nothing, and the later batches of its Safe print
  `skipped: …`. All checks run before the first step is written.
- **A timelock operation executed before B.** If the operation was already `done` at block B of the file, it is
  not searched. The line `timelock operation <id> was executed before block <B> of this …` tells you to import it with the
  plan file of the run that planned it.
- **The write.** Each imported step gets its artifacts from its own logs, and the transaction hash of the step is
  the hash of the executing transaction. A step that already has `state` has its artifacts overwritten, so
  running the same import again gives the same record. When nothing was imported, no record is written and the
  command returns the URL the registry holds for the reference.

Exit code 1 means at least one error line was printed (a failed batch, a log mismatch, a failed check, a failed
step import) or the file was refused. Units that held are still written in the first case.

## Limits

- Safe 1.3.0 and 1.4.1. `plan` refuses a Safe of another version.
- `import-safe` imports `deploy` and `invoke` steps only. Other kinds have no import.
- The artifact of a `deploy` must be in the misc data of the record. A `deploy` that a partial build skipped
  because of a dependency has no artifact there, and its import fails the whole batch, so that
  batch cannot be imported with this record.
- The RPC must serve `eth_getLogs` in windows of 10,000 blocks.
- `cannon plan --safe` needs `anvil` for its local fork.
- Cannon does not talk to the Transaction Service and does not hold a key; proposing, signing and executing are
  yours.
