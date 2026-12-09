import fs from 'node:fs';
import path from 'node:path';
import { SAFE_DEPLOY_DOC, partialBuildHint } from './build';

describe('partial build hint', () => {
	it('the partial-build hint names the Safe flow, not usecannon.com/deploy', () => {
		const lines = partialBuildHint('flow:1.0.0@main', 'ipfs://Qm…');
		const text = lines.join('\n');
		expect(lines).toEqual([
			'- Run cannon pin ipfs://Qm… to pin the partial deployment package on IPFS.',
			'- Steps whose signer is a Safe or a timelock go through the Safe flow:',
			'    cannon plan flow:1.0.0@main --cannonfile <cannonfile> --safe <safe> [--timelock <timelock>] --out <dir>',
			'  then propose, sign and execute the batches it prints, run',
			'    cannon alter flow:1.0.0@main import-safe <dir>/plan.json',
			`  and build again. See ${SAFE_DEPLOY_DOC}`,
		]);
		expect(SAFE_DEPLOY_DOC).toBe('https://github.com/alxwlw/cannon/blob/dev/docs/safe-deploy.md');
		expect(text).not.toContain('usecannon.com/deploy');
	});

	it('build.ts no longer points at usecannon.com/deploy', () => {
		const source = fs.readFileSync(path.join(__dirname, 'build.ts'), 'utf8');
		expect(source).not.toContain('usecannon.com/deploy');
	});
});
