// Pure logic of the cannon-plan action: the verdict of a run, the body of the pull request comment and the
// check of the inputs. No env, no files, no network: the glue that reads them is a separate module.

export const COMMENT_LIMIT = 65536;
export const SUMMARY_LIMIT = 1048576;

const FAIL_ON = ['drift', 'any'];
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const bytes = (s) => Buffer.byteLength(s, 'utf8');

function failOnError(failOn) {
	return `fail-on must be "drift" or "any", got "${failOn}"`;
}

/** Counts what makes `cannon plan` exit 2, by the rules of `exitCodeOf` in the CLI. */
export function countReasons(report) {
	const steps = report?.steps ?? [];
	const pending = report?.pending ?? [];
	const stages = report?.safe?.stages ?? [];
	const drift = steps.filter((s) => s.status === 'drift' || s.orphan?.conflicting === true).length;
	const pendingCount = pending.filter(
		(p) =>
			p.change === 'added' ||
			p.change === 'changed' ||
			p.change === 'removed' ||
			p.change === 'not-executed',
	).length;
	// the batches of the top level and the ones nested in a timelock stage (`schedule`, `execute` of kind batch)
	const batches = stages.flatMap((s) =>
		s.kind === 'batch' ? [s] : s.kind === 'timelock' ? [s.schedule, s.execute] : [],
	);
	const refused = batches
		.filter((b) => b?.kind === 'batch')
		.reduce((n, b) => n + (b.signatures ?? []).filter((x) => !x.accepted).length, 0);
	const unknown = report?.safe?.unknownSignatures?.length ?? 0;
	return { drift, pending: pendingCount, signatures: refused + unknown };
}

export function verdict({ exitCode, report, failOn }) {
	if (!FAIL_ON.includes(failOn)) throw new Error(failOnError(failOn));
	const counts = countReasons(report);
	const make = (outcome, fail, message) => ({ outcome, exitCode, ...counts, fail, message });

	if (report && report.version !== undefined && report.version !== 1) {
		return make('error', true, `plan.json version ${report.version} is not supported, expected 1`);
	}
	if (exitCode === 0 && !report) {
		// the action always passes --out, and the CLI writes both files on every run that exits 0
		return make(
			'error',
			true,
			'the CLI exited 0 but wrote no plan.json: it did not run a plan (is cli-command the CLI of the fork?)',
		);
	}
	if (exitCode === 0) return make('in-sync', false, 'in sync: nothing drifted, nothing is pending');
	if (exitCode === 2 && report) {
		const { drift, pending, signatures } = counts;
		if (drift > 0 || signatures > 0) {
			return make(
				'drift',
				true,
				`drift: ${drift} drifted row(s), ${signatures} refused or unknown Safe signature(s), ${pending} pending step(s)`,
			);
		}
		if (pending > 0) {
			return make(
				'pending',
				failOn === 'any',
				`pending: ${pending} step(s) the cannonfile adds, changes or removes, or the record did not execute; nothing drifted`,
			);
		}
		return make(
			'drift',
			true,
			'exit 2, but plan.json names no drift, pending step or Safe signature: treated as a drift',
		);
	}
	return make(
		'error',
		true,
		`the run failed (exit ${exitCode}): the checks did not finish, this is not a drift`,
	);
}

/** Cuts a string to at most `budget` bytes of UTF-8 on a code point boundary. */
function cutBytes(text, budget) {
	const buf = Buffer.from(text, 'utf8');
	let end = Math.min(budget, buf.length);
	while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString('utf8');
}

/** Fits `text` into `maxBytes`: at the last whole line, then `tail`; a text without a line break is cut by code point. */
export function fitBody(text, maxBytes, tail) {
	if (bytes(tail) > maxBytes)
		throw new Error(`the tail is ${bytes(tail)} bytes, over the limit ${maxBytes}`);
	if (bytes(text) <= maxBytes) return text;
	const prefix = cutBytes(text, maxBytes - bytes(tail));
	const nl = prefix.lastIndexOf('\n');
	return (nl >= 0 ? prefix.slice(0, nl + 1) : prefix) + tail;
}

export function commentMarker(packageRef, chainId) {
	return `<!-- cannon-plan:${packageRef}${chainId ? `@${chainId}` : ''} -->`;
}

export function artifactName(packageRef, chainId) {
	const name = `cannon-plan-${packageRef}${chainId ? `-${chainId}` : ''}`;
	return name.replace(/[^A-Za-z0-9._-]/g, '-');
}

export function renderBody({ marker, verdict: v, markdown, runUrl, artifact, limit }) {
	const lines = [
		...(marker ? [marker] : []),
		`### cannon plan: \`${v.outcome}\``,
		'',
		v.message,
		'',
		markdown ?? `No report was written: see the [run log](${runUrl}).`,
	];
	const tail = `\n\n_Truncated: the full report is plan.md in the artifact \`${artifact}\` of [this run](${runUrl})._\n`;
	return fitBody(lines.join('\n'), limit, tail);
}

export function checkInputs({ packageRef, failOn, cliVersion, cliCommand, comment }) {
	const errors = [];
	if (!packageRef) errors.push('package-ref is required');
	if (!FAIL_ON.includes(failOn)) errors.push(failOnError(failOn));
	if (comment !== 'true' && comment !== 'false') {
		errors.push(`comment must be "true" or "false", got "${comment}"`);
	}
	if (cliVersion && cliCommand) {
		errors.push('set cli-version or cli-command, not both');
	} else if (!cliVersion && !cliCommand) {
		errors.push(
			'set cli-version (an exact version of @alxwlw/cannon-cli that has cannon plan) or cli-command',
		);
	} else if (cliVersion && !EXACT_VERSION.test(cliVersion)) {
		errors.push(
			`cli-version must be an exact version such as 1.2.3 or 1.2.3-tag.4, got "${cliVersion}"`,
		);
	}
	return errors;
}
