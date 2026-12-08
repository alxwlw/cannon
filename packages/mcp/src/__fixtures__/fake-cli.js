'use strict';
// A stand-in for the cannon CLI entry, branching on argv[2]. Used by run-cli.test.ts.
const { spawn } = require('node:child_process');

const [, , mode, arg] = process.argv;

switch (mode) {
	case 'args':
		process.stdout.write(JSON.stringify(process.argv.slice(3)));
		break;
	case 'env':
		process.stdout.write(JSON.stringify(process.env));
		break;
	case 'exit':
		process.stdout.write('out');
		process.stderr.write('err');
		process.exitCode = Number(arg);
		break;
	case 'hang': {
		const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
			stdio: 'inherit',
		});
		process.stdout.write(`${grandchild.pid}\n`);
		setInterval(() => {}, 1000);
		break;
	}
	case 'flood': {
		const block = Buffer.alloc(64 * 1024, 'x');
		let left = 10 * 1024 * 1024;
		const write = () => {
			while (left > 0) {
				left -= block.length;
				if (!process.stdout.write(block)) {
					process.stdout.once('drain', write);
					return;
				}
			}
		};
		write();
		break;
	}
	case 'slow':
		process.stdout.write(`start ${Date.now()}\n`);
		setTimeout(() => process.stdout.write(`end ${Date.now()}\n`), Number(arg));
		break;
	default:
		process.stderr.write(`unknown mode ${mode}\n`);
		process.exitCode = 64;
}
