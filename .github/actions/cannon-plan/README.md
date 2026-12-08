# cannon-plan

A composite action that runs `cannon plan` against a live chain as a CI gate. It checks a deployed package against the
chain and, with `cannonfile`, lists what the next build would change. It then writes the report to the job summary, keeps
it in one pull request comment and uploads it as an artifact. The job fails when the outcome calls for it (see
"Outcomes").

Pin the action to a commit of the fork. The job needs `pull-requests: write` for the comment:

```yaml
jobs:
  plan:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: alxwlw/cannon/.github/actions/cannon-plan@<commit sha>
        with:
          package-ref: my-protocol:1.0.0@main
          rpc-url: ${{ secrets.RPC_URL }}
          chain-id: '1'
          cannonfile: cannonfile.toml
          cli-version: '<exact version of @alxwlw/cannon-cli with cannon plan>'
```

A full workflow for a consumer is [`examples/plan-gate/cannon-plan.yml`](../../../examples/plan-gate/cannon-plan.yml).

## Inputs

| input               | default        | meaning                                                                                                       |
| ------------------- | -------------- | ------------------------------------------------------------------------------------------------------------- |
| `package-ref`       | required       | The package to check, `name:version@preset`                                                                   |
| `rpc-url`           | required       | RPC endpoint of the chain; an empty value fails the gate, or skips it in a pull request from a fork           |
| `chain-id`          | empty          | Chain id of the package record (`--chain-id`)                                                                 |
| `cannonfile`        | empty          | A cannonfile to compare with the record (`--cannonfile`)                                                      |
| `hints`             | empty          | A hints module (`--hints`)                                                                                    |
| `depth`             | empty          | Levels of cloned packages to walk into (`--depth`)                                                            |
| `block`             | empty          | Block to read every check at (`--block`)                                                                      |
| `registry-rpc-url`  | empty          | RPC endpoint of the registry (`CANNON_REGISTRY_RPC_URL`)                                                      |
| `ipfs-url`          | empty          | IPFS endpoint (`CANNON_IPFS_URL`)                                                                             |
| `cli-version`       | empty          | Exact version of `@alxwlw/cannon-cli` to install, such as `1.2.3` or `1.2.3-tag.4`; not a range or a dist-tag |
| `cli-command`       | empty          | A command to run instead of installing the CLI; split on spaces only                                          |
| `node-version`      | `22`           | Node.js version                                                                                               |
| `fail-on`           | `drift`        | `drift`: the gate fails on a drift or an error. `any`: it also fails on a pending change                      |
| `comment`           | `true`         | Write the report as one pull request comment, `true` or `false`                                               |
| `github-token`      | `github.token` | Token that writes the pull request comment                                                                    |
| `working-directory` | `.`            | Directory to run the CLI in                                                                                   |

Set exactly one of `cli-version` and `cli-command`. The input check runs after `setup-node` and before the CLI is
installed. It fails on an empty `package-ref`, on both set, on neither set, on a `cli-version` that is not an exact
version, and on a `fail-on` or `comment` with another value.
The values reach the shell only through `env:` and as quoted arguments: a `package-ref` such as `x$(id)` is a literal
argument of the CLI, and nothing runs.

## Outputs

| output            | meaning                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `outcome`         | `in-sync`, `pending`, `drift`, `error` or `skipped`                                       |
| `exit-code`       | The exit code of `cannon plan`, as it came; empty when `cannon plan` did not run          |
| `drift-count`     | Rows that drifted, with orphans that conflict with a declared step                        |
| `pending-count`   | Steps the cannonfile adds, changes or removes, and steps of the record it did not execute |
| `signature-count` | Safe signatures a batch refuses, or that no batch has                                     |
| `plan-json`       | Path of the JSON report, empty when there is none                                         |
| `plan-md`         | Path of the Markdown report, empty when there is none                                     |
| `artifact-name`   | Name of the artifact that holds the report                                                |

The outputs are set when the gate fails too: a later step with `if: always()` (or a step after `continue-on-error: true`)
reads them.

## Outcomes

The outcome follows from the exit code of `cannon plan` and from the JSON report, by the rules of `verdict` in
[`gate.mjs`](./gate.mjs). `fail-on` decides only whether a `pending` run fails the job.

| exit code of `cannon plan`                                        | what is in the JSON report                                                                                     | `outcome` | `fail-on: drift` | `fail-on: any` |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------- | ---------------- | -------------- |
| `0`                                                               | read for its `version` (not `1` is an `error`) and for the counts, not for the outcome                         | `in-sync` | passes           | passes         |
| `2`                                                               | only pending steps: `added`, `changed`, `removed` or `not-executed`, no drift, no refused or unknown signature | `pending` | passes           | fails          |
| `2`                                                               | a drift, an orphan that conflicts with a declared step, a refused or an unknown Safe signature                 | `drift`   | fails            | fails          |
| `2`                                                               | none of these (no reason is named)                                                                             | `drift`   | fails            | fails          |
| `1`, any other code, or `0` or `2` without a readable JSON report | whatever is there: it is shown, not trusted                                                                    | `error`   | fails            | fails          |
| none: `rpc-url` is empty, in a pull request from a fork           | no run                                                                                                         | `skipped` | passes           | passes         |
| none: `rpc-url` is empty, anywhere else                           | no run                                                                                                         | `error`   | fails            | fails          |
| none: a step before `cannon plan` failed                          | no run                                                                                                         | `error`   | fails            | fails          |

A JSON report whose `version` is not `1` is an `error` whatever the exit code is, because the counts cannot be read from
it. The run that exits `2` with a drift row and pending steps is a `drift`.

Exit `0` with no report is an `error` too: the action always passes `--out`, and the CLI writes the JSON and the Markdown
report on every run that exits `0`, so a missing report means the command did not run a plan (a `cli-command` that is not the
CLI of the fork, or `plan --help`).

### Exit code 1

Exit code 1 is an `error`, never a drift. It means that the checks did not finish:

- wrong options, an RPC of another chain, or a record, a registry or a block that cannot be read;
- a read of the live chain that failed on the RPC transport after the retries (4 retries with exponential backoff from 150 ms; `rpc:transport-error`
  in the summary of the report). The report is still written, and the comment shows it under the line "the run failed".

A flaky RPC gives a red gate without a drift. Re-run the job: this is not a drift, and the comment of the next run replaces
this one. A run that fails before the JSON report is written updates the same comment with the failure, so an old "in sync"
does not stay on the pull request. This holds when a step before `cannon plan` fails too (the input check, the install of
the CLI, `setup-node`): the report step of the action runs unless the run was cancelled, and the comment says "the action
failed before cannon plan ran: see the run log". A pull request from a fork gets no comment in either case.

## The version of the CLI

- `cli-version` is an exact version of `@alxwlw/cannon-cli`, and has no default.
- `cannon plan` is not in `2.26.1-nonce.4` (dist-tag `nonce`) or in `2.26.1-nonce.3` (`latest`). The first version with
  `plan` is the next release of the fork. Until it is out, build the CLI of this repository and pass it as `cli-command`:
  the job `anvil` of [`plan-gate.yml`](../../workflows/plan-gate.yml) does it with `actions/checkout`, `pnpm/action-setup`,
  `actions/setup-node` (with `cache: pnpm`), then `pnpm i --frozen-lockfile --filter @usecannon/builder --filter @usecannon/cli --filter @usecannon/lsp --filter @usecannon/skill --filter @usecannon/registry --filter @usecannon/mcp --filter hardhat-cannon --filter './examples/*'`
  and `pnpm build`, and passes `cli-command: node ${{ github.workspace }}/packages/cli/bin/cannon.js`.
- `cli-command` is split on spaces only, with no quotes or escapes: `node /path/to/cannon.js` works, and a path with a
  space does not. It runs without a shell, so `x$(id)` and `;` have no meaning in it.

## Pull requests from forks

A pull request from a fork gets no secrets, so `rpc-url` is empty and the outcome is `skipped`. The job passes with a
notice, and no comment is written (the token of such a run cannot write). Do not switch the workflow to
pull_request_target to get the secrets: `--hints` runs a JavaScript file of the checked-out branch, and that code would
run with the secrets.

A Dependabot pull request in the same repository gets no Actions secrets either, but it is not a fork, so an empty
`rpc-url` there is an `error`, not `skipped`. Give the RPC secret to Dependabot (the Dependabot secrets of the
repository), or skip the job for `dependabot[bot]`.

## The comment and the artifact

- The comment is one per package and chain. It starts with the marker `<!-- cannon-plan:<package-ref>[@<chain-id>] -->`,
  with `package-ref` as given, character for character. The action updates the first comment that starts with the marker,
  or creates one. A failure to write the comment is a warning: the outcome is not changed.
- Two gates of one package on different chains set `chain-id` each, so that the markers differ. Without `chain-id`, two
  gates of one package share a comment.
- The report is in three places: the pull request comment, the job summary, and the artifact `cannon-plan-<package-ref>[-<chain-id>]`
  (characters outside `A-Z a-z 0-9 . _ -` become `-`) with the JSON and the Markdown report. The artifact is uploaded only
  when a report exists, though the output `artifact-name` is always set.
- A comment is cut at 65 536 bytes, at the last whole line, with a line that links to the artifact and the run. The job
  summary has the limit of 1 MiB.

## The registry and IPFS

`cannon plan` takes the record of the package from the registry and its data from IPFS. `registry-rpc-url` and `ipfs-url`
set `CANNON_REGISTRY_RPC_URL` and `CANNON_IPFS_URL` for the run. An empty input leaves the setting as it is.

## The cache of IPFS reads

The action does not cache. `cannon plan` reads the record from IPFS on every run, so a gateway that flaps turns into
exit code 1. The CLI keeps what it reads in `ipfs_cache` under `CANNON_DIRECTORY` (`~/.local/share/cannon` by default:
`DEFAULT_CANNON_DIRECTORY` in `packages/cli/src/constants.ts`, the subdirectory in `packages/cli/src/loader.ts`). The consumer
adds an `actions/cache` step before the action over `~/.local/share/cannon/ipfs_cache`: IPFS entries are
content-addressed, so a fixed key prefix with a restore key is enough, and [`cannon-plan.yml`](../../../examples/plan-gate/cannon-plan.yml)
has the step.

## Load on the RPC

Every check reads the same block, and each `invoke` step is one `eth_call`: hundreds of steps are hundreds of calls, and a
recordless run (`package-ref` is the path of a cannonfile) forks the chain with anvil and reads from the fork too, so the
runner needs Foundry for it; with the `cannonfile` input the pending check reads no chain. Use an RPC of your own for `rpc-url`, not a public endpoint: a rate limit
turns into exit code 1.

## Example

[`examples/plan-gate`](../../../examples/plan-gate/README.md) builds a package on anvil and runs this action in seven
scenarios. The job `anvil` of [`plan-gate.yml`](../../workflows/plan-gate.yml) asserts the outcome and the exit code of each.
