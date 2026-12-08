// The glue step of the cannon-plan action: env in; GITHUB_OUTPUT, GITHUB_STEP_SUMMARY and one PR comment out.
// Subcommands: `inputs` (check the inputs) and `report` (verdict, outputs, summary, comment).

import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
	COMMENT_LIMIT,
	SUMMARY_LIMIT,
	artifactName,
	checkInputs,
	commentMarker,
	renderBody,
	verdict,
} from './gate.mjs';
import { prContext, upsertComment } from './github.mjs';

const TITLE = 'title=cannon plan';

function readOptional(path) {
	return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

function readJson(path) {
	const text = readOptional(path);
	if (text === null) return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

function inputs({ env, log }) {
	const errors = checkInputs({
		packageRef: env.PACKAGE_REF,
		failOn: env.FAIL_ON,
		cliVersion: env.CLI_VERSION,
		cliCommand: env.CLI_COMMAND,
		comment: env.COMMENT,
	});
	for (const error of errors) log(`::error ${TITLE}::${error}`);
	return errors.length > 0 ? 1 : 0;
}

function writeOutputs(path, values) {
	const text = Object.entries(values)
		.map(([key, value]) => `${key}=${String(value).replace(/[\r\n]+/g, ' ')}\n`)
		.join('');
	appendFileSync(path, text);
}

async function report({ env, fetch, log }) {
	const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
	const artifact = artifactName(env.PACKAGE_REF, env.CHAIN_ID);
	const pr = prContext(readJson(env.GITHUB_EVENT_PATH ?? '') ?? {}, env.GITHUB_REPOSITORY);

	let v;
	let markdown = null;
	let planJson = '';
	let planMd = '';
	if (!env.PLAN_EXIT_CODE && env.PLAN_OUTCOME && env.PLAN_OUTCOME !== 'success') {
		// an earlier step failed, or the plan step did before it recorded a code: the CLI did not run
		v = {
			outcome: 'error',
			exitCode: '',
			drift: 0,
			pending: 0,
			signatures: 0,
			fail: true,
			message: 'the action failed before cannon plan ran: see the run log',
		};
	} else if (!env.PLAN_EXIT_CODE) {
		const skipped = pr?.fromFork === true;
		v = {
			outcome: skipped ? 'skipped' : 'error',
			exitCode: '',
			drift: 0,
			pending: 0,
			signatures: 0,
			fail: !skipped,
			message: skipped
				? 'skipped: rpc-url is empty in a pull request from a fork, which gets no secrets'
				: 'rpc-url is empty',
		};
		if (skipped) log(`::notice ${TITLE}::${v.message}`);
	} else {
		const jsonPath = join(env.PLAN_DIR, 'plan.json');
		const mdPath = join(env.PLAN_DIR, 'plan.md');
		const plan = readJson(jsonPath);
		markdown = readOptional(mdPath);
		planJson = plan === null ? '' : jsonPath;
		planMd = markdown === null ? '' : mdPath;
		v = verdict({ exitCode: Number(env.PLAN_EXIT_CODE), report: plan, failOn: env.FAIL_ON });
	}

	writeOutputs(env.GITHUB_OUTPUT, {
		outcome: v.outcome,
		'exit-code': env.PLAN_EXIT_CODE ?? '',
		'drift-count': v.drift,
		'pending-count': v.pending,
		'signature-count': v.signatures,
		fail: v.fail,
		message: v.message,
		'artifact-name': artifact,
		'plan-json': planJson,
		'plan-md': planMd,
	});
	log(
		`cannon-plan: outcome=${v.outcome} exit=${env.PLAN_EXIT_CODE ?? ''} drift=${v.drift} pending=${v.pending} signatures=${v.signatures}`,
	);

	const body = (extra) => renderBody({ ...extra, verdict: v, markdown, runUrl, artifact });
	appendFileSync(env.GITHUB_STEP_SUMMARY, `${body({ limit: SUMMARY_LIMIT - 1 })}\n`);

	if (env.COMMENT === 'true' && pr) {
		if (pr.fromFork) {
			log(`::notice ${TITLE}::no PR comment: the token of a pull request from a fork cannot write`);
		} else {
			const marker = commentMarker(env.PACKAGE_REF, env.CHAIN_ID);
			try {
				const result = await upsertComment({
					fetch,
					apiUrl: env.GITHUB_API_URL,
					token: env.CANNON_PLAN_TOKEN,
					repository: env.GITHUB_REPOSITORY,
					issue: pr.issue,
					marker,
					body: body({ marker, limit: COMMENT_LIMIT }),
				});
				log(`cannon-plan: comment ${result.action} ${result.url}`);
			} catch (error) {
				log(`::warning ${TITLE}::cannot write the PR comment: ${error.message}`);
			}
		}
	}
	return 0;
}

export async function main({ argv, env, fetch, log }) {
	const [command] = argv;
	if (command === 'inputs') return inputs({ env, log });
	if (command === 'report') return report({ env, fetch, log });
	log(`::error ${TITLE}::unknown subcommand "${command}", expected inputs or report`);
	return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
	process.exitCode = await main({
		argv: process.argv.slice(2),
		env: process.env,
		fetch: globalThis.fetch,
		log: console.log,
	});
}
