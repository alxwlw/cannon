describe('test environment', () => {
	it('keeps JSON.stringify of a bigint throwing inside a test', () => {
		expect(() => JSON.stringify({ v: 1n })).toThrow(TypeError);
	});

	it('serializes a bigint in the realm of the worker, where jest-worker sends results', () => {
		// jest-environment-node installs the worker's own Buffer, so its constructor is the worker realm's Function
		const OuterFunction = Buffer.constructor as FunctionConstructor;
		expect(OuterFunction).not.toBe(Function);
		expect(OuterFunction('return JSON.stringify({ v: 1n })')()).toBe('{"v":"1n"}');
	});
});
