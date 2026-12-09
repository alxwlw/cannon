import {
	ActionKinds,
	addOutputsToContext,
	BUILD_VERSION,
	ChainBuilderRuntime,
	ChainDefinition,
	createInitialContext,
	DeploymentInfo,
	getOutputs,
	PackageReference,
	StepState,
} from '@usecannon/builder';
import Debug from 'debug';

const debug = Debug('cannon:cli:import-step');

/**
 * Imports the transactions `existingKeys` as the step `stepName` of the record `deployInfo` and writes the result into
 * `deployInfo.state[stepName]`. This is `cannon alter <ref> import`, one step at a time. The context comes from
 * `deployInfo` on every call, so a step sees the steps imported before it. The caller restores the misc of the record.
 *
 * `runtimeFor` is a factory: the branch of a step missing from the state asks the builder twice, and a caller that
 * serves a transaction per call (`import-safe`) needs a fresh runtime, with fresh cursors, for each question.
 */
export async function importStep(
	runtimeFor: () => ChainBuilderRuntime,
	deployInfo: DeploymentInfo,
	stepName: string,
	existingKeys: string[],
	o: { meta: any; chainId: number; fullPackageRef: string; populateMissing: boolean },
): Promise<void> {
	const { meta, chainId, fullPackageRef, populateMissing } = o;

	const buildContext = async () => {
		const ctx = await createInitialContext(
			new ChainDefinition(deployInfo.def),
			meta,
			chainId,
			deployInfo.options,
		);
		const outputs = await getOutputs(
			runtimeFor(),
			new ChainDefinition(deployInfo.def),
			deployInfo.state,
		);
		addOutputsToContext(ctx, outputs);
		return ctx;
	};

	const ctx = await buildContext();

	const stepAction = ActionKinds[stepName.split('.')[0]];

	if (!stepAction.importExisting) {
		throw new Error(
			`The given operation ${stepName} does not support import. Consider using mark-complete, mark-incomplete`,
		);
	}

	const def = new ChainDefinition(deployInfo.def);
	let config;
	let configResolved = true;
	try {
		config = def.getConfig(stepName, ctx);
	} catch {
		config = {};
		configResolved = false;
	}

	// When config couldn't be resolved from the def (missing step definition),
	// synthesize a minimal config from the transaction receipts so that
	// importExisting can still record the txns (events won't be decoded).
	if (!configResolved && !config.target && populateMissing) {
		const runtime = runtimeFor();
		const receipts = await Promise.all(
			existingKeys.map((key) =>
				runtime.provider.getTransactionReceipt({ hash: key as `0x${string}` }),
			),
		);
		config.target = receipts.map((r) => r.to);
		config.abi = '[]';
	}

	let pkgRef: PackageReference | null;
	try {
		pkgRef = def.getPackageRef(ctx);
	} catch {
		pkgRef = new PackageReference(fullPackageRef);
	}

	const importExisting = await stepAction.importExisting(
		runtimeFor(),
		ctx,
		config,
		{ currentLabel: stepName, ref: pkgRef },
		existingKeys,
	);

	if (deployInfo.state[stepName]) {
		deployInfo.state[stepName].artifacts = importExisting;
	} else if (!configResolved && populateMissing) {
		// Step not in def or state — outer importExisting already ran with synthesized
		// config, just record the result with a SKIP hash since we can't compute a
		// real one without the step definition.
		debug(`Operation ${stepName} not found, recording with synthesized config...`);
		deployInfo.state[stepName] = {
			artifacts: importExisting,
			hash: 'SKIP',
			version: BUILD_VERSION,
		};
	} else {
		debug(`Operation ${stepName} not found, populating...`);
		try {
			deployInfo.state[stepName] = {} as StepState;

			const ctx = await buildContext();

			deployInfo.state[stepName].artifacts = await stepAction.importExisting(
				runtimeFor(),
				ctx,
				config,
				{ currentLabel: stepName, ref: pkgRef },
				existingKeys,
			);

			// Recompute hash for this step in case there is a mismatch
			const h = await new ChainDefinition(deployInfo.def).getState(
				stepName,
				runtimeFor(),
				ctx,
				false,
			);
			deployInfo.state[stepName].hash = h ? h[0] : null;
		} catch (err) {
			throw new Error(
				`Operation ${stepName} not found in deployment state and could not be populated by Cannon, here are the available operation options: \n ${Object.keys(
					deployInfo.state,
				)
					.map((s) => `\n ${s}`)
					.join('\n')}`,
			);
		}
	}
}
