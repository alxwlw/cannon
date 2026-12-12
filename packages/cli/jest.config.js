module.exports = {
	roots: ['<rootDir>/src', '<rootDir>/test/jest'],
	testEnvironment: '<rootDir>/test/jest/environment.js',
	testTimeout: 60000,
	transform: {
		'^.+\\.tsx?$': 'ts-jest',
	},
	testRegex: '(/__tests__/.*|\\.(test|spec))\\.tsx?$',
	moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
};
