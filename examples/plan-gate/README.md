# plan-gate

An example for the [`cannon-plan` action](../../.github/actions/cannon-plan/README.md): a package that is built on a local
anvil, then checked with `cannon plan` in four outcomes.

## What is in it

- `Counter` and `Greeter`, two contracts joined by a `router.Router` step, and a `Proxy` that forwards to the router.
- `invoke.setCount` and `invoke.setGreeting`, both sent to the `Proxy`.
- `plan-hints.mjs`, a hints module for `setGreeting`: it stores a string, so `cannon plan` cannot derive a getter for it.
  The module reads `greet()` and compares it with the argument of the step. Without `--hints` the row is `unchecked`
  (`no derivable getter`), and the exit code stays `0`.
- `cannonfile.pending.toml`, the same cannonfile with one literal argument of `invoke.setGreeting` changed. It stands for
  a change that is not deployed yet.

The example needs no registry and no IPFS: the build is local and `cannon plan` reads the record from the local
`CANNON_DIRECTORY`.

## Run it by hand

You need Foundry (`anvil`, `cast` and `forge`, the fork's CI pins `v1.10.0`), `jq` and a built CLI (`pnpm i` and `pnpm build`
in the root of the repository). Run everything from `examples/plan-gate`, in one shell.

Start anvil, and point the CLI at a clean directory and at an offline registry:

```bash
anvil --chain-id 31337 --port 8545 &

export CANNON_DIRECTORY="$(mktemp -d)"
export CANNON_REGISTRY_PRIORITY=offline
export CANNON_REGISTRY_RPC_URL=http://127.0.0.1:8545
export CANNON_REGISTRY_CHAIN_ID=31337
export CANNON_REGISTRY_ADDRESS=0x0000000000000000000000000000000000000c0c
RPC=http://127.0.0.1:8545
# the key of the second anvil test account
PRIVATE_KEY=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d
cannon() { node ../../packages/cli/bin/cannon.js "$@"; }
REF=examples-plan-gate:0.0.1@main
OUT_DIR=out-plan
```

`cannon build` reads the registry contract before it builds. A stub with an empty answer (no package, owner 0) stands in
for it:

```bash
word() { printf '%064x' "$1"; }
empty_record="$(word 32)$(word 0)$(word 160)$(word 192)$(word 0)$(word 0)$(word 0)$(word 0)"
cast rpc anvil_setCode "$CANNON_REGISTRY_ADDRESS" "0x61010080600c6000396000f3$empty_record" --rpc-url "$RPC"
echo "0.0.0:$(date +%s)" > "$CANNON_DIRECTORY/version"
```

Build the package on anvil:

```bash
cannon build --rpc-url "$RPC" --chain-id 31337 --private-key "$PRIVATE_KEY"
```

Then check it. The exit code of each run is the one that the action turns into an outcome.

1. In sync. The record, the cannonfile and the chain agree (exit `0`, outcome `in-sync`):

   ```bash
   cannon plan "$REF" --rpc-url "$RPC" --chain-id 31337 --cannonfile cannonfile.toml --hints plan-hints.mjs --out "$OUT_DIR"
   ```

   The JSON report of the run has the steps `deploy.Counter`, `deploy.Greeter`, `deploy.Proxy`, `router.Router`,
   `invoke.setCount` and `invoke.setGreeting`, all in sync.

2. Pending. The cannonfile changes an argument that is not deployed (exit `2`, outcome `pending`):

   ```bash
   cannon plan "$REF" --rpc-url "$RPC" --chain-id 31337 --cannonfile cannonfile.pending.toml --hints plan-hints.mjs --out "$OUT_DIR"
   ```

   The Markdown report lists `| invoke.setGreeting | changed |` under `## Will change`.

3. Drift. Someone changes the count on chain behind the plan's back (exit `2`, outcome `drift`):

   ```bash
   proxy=$(jq -r '.steps[] | select(.step == "invoke.setCount") | .target.address' "$OUT_DIR"/plan.json)
   cast send "$proxy" 'setCount(uint256)' 3 --rpc-url "$RPC" --private-key "$PRIVATE_KEY"
   cannon plan "$REF" --rpc-url "$RPC" --chain-id 31337 --cannonfile cannonfile.toml --hints plan-hints.mjs --out "$OUT_DIR"
   ```

   The row `invoke.setCount` expects `["1"]` and finds `["3"]`.

4. Error. `--chain-id` differs from the chain of the RPC (exit `1`, outcome `error`, no report is written):

   ```bash
   cannon plan "$REF" --rpc-url "$RPC" --chain-id 1 --cannonfile cannonfile.toml --hints plan-hints.mjs --out "$OUT_DIR"
   ```

Stop anvil when you are done. Use a fresh `CANNON_DIRECTORY` and a fresh anvil for a second pass: the drift of step 3
stays on that chain.

## Where CI runs it

The job `anvil` of [`.github/workflows/plan-gate.yml`](../../.github/workflows/plan-gate.yml) builds the example on anvil
and runs the action in seven scenarios (clean, pending, pending again, pending with `fail-on: any`, drift, error and an
injection probe). It then asserts the outcome and the exit code of each, and that one pull request has exactly one comment
with the marker of the package.

## For your own repository

[`cannon-plan.yml`](./cannon-plan.yml) is a workflow for a consumer. It is outside `.github/workflows`, so it does not
run here: copy it to the `.github/workflows` of your repository and fill in the placeholders.
