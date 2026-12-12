// jest-worker sends a file's result to the parent with JSON, which throws on a bigint in `expected` and `actual`.
// This module is loaded in the worker's own realm (setupFiles run in the test's vm context), so it patches the right BigInt.
Object.defineProperty(BigInt.prototype, 'toJSON', {
	configurable: true,
	writable: true,
	enumerable: false,
	value: function toJSON() {
		return `${this}n`;
	},
});

module.exports = require('jest-environment-node').TestEnvironment;
