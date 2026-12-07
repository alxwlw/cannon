
cd "$CANNON_REPO_DIR/examples/solar-project" || exit 1

# build a project that forge compiles with Solar
$CANNON build

# inspect, verify that the build completed
inspectResult=$($CANNON inspect solar-counter:latest)

# deploy status is complete
[[ "$inspectResult" =~ "Deploy Status: complete" ]]
