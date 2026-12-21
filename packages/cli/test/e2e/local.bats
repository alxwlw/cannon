#!/usr/bin/env bats

# This turns on native debug logs on bash
# set -x

# File pre-run hook
setup_file() {
  load helpers/bats-helpers.sh
  _setup_file

  # The default registry RPC key is shared and answers 429 late in the day, and the example
  # builds do read the registry. A CANNON_SETTINGS already set by the caller wins.
  export CANNON_SETTINGS="${CANNON_SETTINGS:-$(cat "$CANNON_REPO_DIR/packages/cli/test/e2e/config/public-registries.json")}"

  export CANNON="node $CANNON_REPO_DIR/packages/cli/bin/cannon.js"

  cd $CANNON_DIRECTORY
}

# File post-run hook
teardown_file() {
  load helpers/bats-helpers.sh
  _teardown_file
}

# Test pre-hook
setup() {
  load helpers/bats-helpers.sh
  _setup;
}

# Test post-hook
teardown() {
  load helpers/bats-helpers.sh
  _teardown
}

@test "Build - Building foundry greeter example locally (Public Source Code)" {
  run build-foundry-local.sh
  echo $output
  assert_success
  assert_file_exists "$CANNON_DIRECTORY/tags/greeter-foundry_latest_13370-main.txt"
}

@test "Build - Building foundry greeter example locally (Private Source Code)" {
  run build-foundry-local-private-source.sh
  echo $output
  assert_success
  assert_file_exists "$CANNON_DIRECTORY/tags/greeter-foundry-private-source_latest_13370-main.txt"
}

@test "Build - Write Scripts with Foundry" {
  run build-foundry-write-script.sh cast
  run build-foundry-write-script.sh ethers
  run build-foundry-write-script.sh foundry
  #run build-foundry-write-script.sh json # this is currently not stable
  echo $output
  assert_success
}

@test "Build - Building hardhat router example locally" {
  run build-router-local.sh
  echo $output
  assert_output --partial 'examples-router-architecture:0.0.1@main built for Cannon (Chain ID: 13370)'
  assert_file_exists "$CANNON_DIRECTORY/tags/examples-router-architecture_latest_13370-main.txt"
  assert_success
}

@test "Diff - Find difference between contracts" {
  run diff.sh
  echo $output
  assert_success
}

@test "Test - Basic Capabilities" {
  run test.sh
  echo $output
  assert_success
}

@test "Build - Forge compile error displays stdout/stderr" {
  run build-foundry-compile-error.sh
  echo $output
  assert_output --partial 'forge build failed'
  assert_output --partial 'forge stdout:'
  assert_output --partial 'forge stderr:'
  assert_success
}

@test "Build - Solar compiler example" {
  run build-solar.sh
  echo $output
  assert_success
  assert_file_exists "$CANNON_DIRECTORY/tags/solar-counter_latest_13370-main.txt"
}
