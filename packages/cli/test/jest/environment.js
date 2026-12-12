// jest-worker sends a file's result to the parent with JSON, which throws on a bigint in
// `expected` and `actual`. Jest's environment loader runs this module in the worker's outer realm,
// outside the test's vm context, and the `JSON.stringify` of jest-worker's message to the parent runs
// in that realm, so the patch goes on that realm's BigInt.
Object.defineProperty(BigInt.prototype, 'toJSON', {
	configurable: true,
	writable: true,
	enumerable: false,
	value: function toJSON() {
		return `${this}n`;
	},
});

module.exports = require('jest-environment-node').TestEnvironment;
