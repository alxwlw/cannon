module.exports = {
	roots: ['<rootDir>/src', '<rootDir>/test/jest'],
	testEnvironment: '<rootDir>/test/jest/environment.js',
	testTimeout: 60000,
	globalSetup: '<rootDir>/test/jest/global-setup.ts',
	globalTeardown: '<rootDir>/test/jest/global-teardown.ts',
	transform: {
		'^.+\\.tsx?$': 'ts-jest',
	},
	testRegex: '(/__tests__/.*|\\.(test|spec))\\.tsx?$',
	moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
};
