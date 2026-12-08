import * as viem from 'viem';
import { planCommandOptions } from './options';

const safe = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
const multisend = '0x9641d764fc13c8B624c04430C7356C1C7C8102e2';
const timelock = '0x' + 'ab'.repeat(20);

describe('planCommandOptions', () => {
	it('parses every plan option', () => {
		const parsed = planCommandOptions('pkg:1.0.0@main', {
			chainId: '10',
			rpcUrl: 'http://rpc.invalid',
			cannonfile: 'cannonfile.toml',
			hints: 'hints.js',
			block: '123',
			depth: '2',
			bytecode: false,
			out: 'out',
			json: true,
			anchors: 'anchors.json',
			safe: safe.toLowerCase(),
			safeNonce: '7',
			safeSignatures: 'sigs.json',
			safeMultisend: multisend.toLowerCase(),
			timelock,
			timelockSalt: '0x' + 'AB'.repeat(32),
		});
		expect(parsed).toEqual({
			packageRef: 'pkg:1.0.0@main',
			chainId: 10,
			rpcUrl: 'http://rpc.invalid',
			cannonfile: 'cannonfile.toml',
			hints: 'hints.js',
			block: 123n,
			depth: 2,
			bytecode: false,
			out: 'out',
			json: true,
			anchors: 'anchors.json',
			safe,
			safeNonce: 7n,
			safeSignatures: 'sigs.json',
			safeMultisend: multisend,
			timelock: viem.getAddress(timelock),
			timelockSalt: '0x' + 'ab'.repeat(32),
		});
	});

	it('leaves the optional values undefined and keeps the bytecode checks on', () => {
		const parsed = planCommandOptions('pkg:1.0.0', { rpcUrl: 'http://rpc.invalid' });
		expect(parsed).toEqual({
			packageRef: 'pkg:1.0.0',
			chainId: undefined,
			rpcUrl: 'http://rpc.invalid',
			cannonfile: undefined,
			hints: undefined,
			block: undefined,
			depth: undefined,
			bytecode: true,
			out: undefined,
			json: false,
			anchors: undefined,
			safe: undefined,
			safeNonce: undefined,
			safeSignatures: undefined,
			safeMultisend: undefined,
			timelock: undefined,
			timelockSalt: undefined,
		});
	});

	it('rejects a --timelock that is not an address', () => {
		expect(() =>
			planCommandOptions('pkg:1.0.0', { rpcUrl: 'http://rpc.invalid', timelock: '0x12' }),
		).toThrow(new Error('--timelock must be an address, got "0x12"'));
	});

	it.each(['0x12', 'ab'.repeat(32), '0x' + 'g'.repeat(64), '0x' + 'ab'.repeat(33)])(
		'rejects a --timelock-salt that is not 32 bytes of hex: %s',
		(v) => {
			expect(() =>
				planCommandOptions('pkg:1.0.0', { rpcUrl: 'http://rpc.invalid', timelockSalt: v }),
			).toThrow(
				new Error(`--timelock-salt must be 32 bytes of hex (0x + 64 hex digits), got "${v}"`),
			);
		},
	);

	it('requires --rpc-url', () => {
		expect(() => planCommandOptions('pkg:1.0.0', {})).toThrow(
			new Error('--rpc-url is required: cannon plan reads the chain it checks against'),
		);
	});

	it('rejects a non-integer --block', () => {
		expect(() =>
			planCommandOptions('pkg:1.0.0', { rpcUrl: 'http://rpc.invalid', block: '-1' }),
		).toThrow(new Error('--block must be a non-negative integer, got "-1"'));
	});
});
