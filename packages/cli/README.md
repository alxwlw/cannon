# Cannon Command Line Interface

## Install the CLI

Use npm to install the CLI:

```bash
npm i -g @alxwlw/cannon-cli
```

## Run a Package

Run a package from [the registry](https://usecannon.com/search):

```bash
cannon greeter
```

## Run E2E Tests

We use bats as our main testing infrastructure for end-to-end tests. To run the e2e suite, just run the following command in your terminal:

```bash
pnpm run test-e2e
```

Note: if you're using MacOS, you will need to install parallel before running the E2E tests: https://www.gnu.org/software/parallel/

## Setup to Build

To deploy protocols and create your own packages (i.e. build Cannonfiles), first run the `setup` command:

```bash
cannon setup
```

## Deploy through a Safe

To deploy steps that a Safe or a timelock signs, run `cannon build` with an EOA key, then
`cannon plan <ref> --cannonfile <cannonfile> --safe <address> [--timelock <address>] --out <dir>` to list the batches to propose and execute. After the
Safe has executed them, run `cannon alter <ref> import-safe <dir>/plan.json` to import the executed steps, and
`cannon build` again for the steps that waited for them. The whole flow is described in
[docs/safe-deploy.md](https://github.com/alxwlw/cannon/blob/dev/docs/safe-deploy.md).

See [the website](https://usecannon.com) for the _Getting Started_ guide, documentation, and more.
