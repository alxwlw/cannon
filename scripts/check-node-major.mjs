// Fails when the task runs on another Node major than EXPECTED_NODE_MAJOR (`22`, `24`, `26`).
// moon takes Node through proto, so a workflow step ahead of moon could see another version than the
// task does: the check has to run inside the task.
// Usage: node scripts/check-node-major.mjs
const expected = process.env.EXPECTED_NODE_MAJOR;
const major = process.versions.node.split('.')[0];

if (expected) {
	if (major === expected) {
		console.log(`node ${process.version}, expected major ${expected}`);
	} else {
		console.error(`node ${process.version}, expected major ${expected}`);
		process.exitCode = 1;
	}
} else if (process.env.CI) {
	console.error('EXPECTED_NODE_MAJOR is not set');
	process.exitCode = 1;
} else {
	console.log(`node ${process.version}, no expected major`);
}
