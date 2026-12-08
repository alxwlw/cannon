// The hints module of `cannon plan`: `setGreeting` stores a string, which the automatic rule cannot read back.
export const checks = {
	async setGreeting({ args, address, read }) {
		const live = await read(address, 'function greet() view returns (string)', []);
		return {
			status: live === args[0] ? 'in-sync' : 'drift',
			getter: 'greet',
			expected: args[0],
			actual: live,
			slot: { address, getter: 'greet', keys: '[]' },
		};
	},
};
