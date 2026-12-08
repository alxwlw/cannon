"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TOOLS = exports.traceTool = exports.decodeTool = exports.buildDryRunTool = exports.inspectTool = exports.planTool = exports.TOOL_NAMES = void 0;
const zod_1 = require("zod");
exports.TOOL_NAMES = [
    'cannon_plan',
    'cannon_inspect',
    'cannon_build_dry_run',
    'cannon_decode',
    'cannon_trace',
];
// A free string is passed to commander as an argument: one that starts with "-" would be read as a flag.
const freeString = zod_1.z
    .string()
    .min(1)
    .refine((s) => !s.startsWith('-'), 'must not start with "-"');
const rpcUrl = zod_1.z
    .string()
    .regex(/^(https?|wss?):\/\//, 'must be an http(s) or ws(s) URL')
    .describe('RPC endpoint; when left out the server uses its own CANNON_RPC_URL');
const chainId = zod_1.z.number().int().min(1);
const uint = zod_1.z.number().int().min(0);
const address = zod_1.z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 20-byte hex address');
const hexData = zod_1.z.string().regex(/^(0x)?([0-9a-fA-F]{2})+$/, 'must be hex of even length');
const setting = freeString.regex(/^[A-Za-z_][A-Za-z0-9_]*=/, 'must be name=value');
const weiString = zod_1.z.string().regex(/^[0-9]+$/, 'must be a decimal string of wei');
const planSchema = zod_1.z
    .object({
    packageRef: freeString.describe('Package reference, name:version@preset'),
    chainId: chainId.optional().describe('Chain id of the target chain'),
    rpcUrl: rpcUrl.optional(),
    cannonfile: freeString.optional().describe('Path of the cannonfile to compare against'),
    block: uint.optional().describe('Block number to plan against'),
    depth: uint.optional().describe('Depth of the dependency walk'),
})
    .strict();
exports.planTool = {
    name: 'cannon_plan',
    description: 'Runs "cannon plan --json": compares a package with the state of a chain and reports drift or pending steps. It does not write to the chain or to a registry. Exit code 2 means drift or pending changes and is a report, not a failure.',
    inputSchema: planSchema,
    rpc: 'required',
    toArgs(input, rpc) {
        const args = ['plan', input.packageRef, '--json', '--rpc-url', rpc ?? ''];
        if (input.chainId !== undefined)
            args.push('--chain-id', String(input.chainId));
        if (input.cannonfile !== undefined)
            args.push('--cannonfile', input.cannonfile);
        if (input.block !== undefined)
            args.push('--block', String(input.block));
        if (input.depth !== undefined)
            args.push('--depth', String(input.depth));
        return args;
    },
};
const inspectSchema = zod_1.z
    .object({
    packageRef: freeString.describe('Package reference, name:version@preset'),
    chainId: chainId.optional().describe('Chain id of the package deployment'),
    out: zod_1.z
        .enum(['deploy-json', 'misc-json', 'artifact-json'])
        .default('deploy-json')
        .describe('Which part of the package to print'),
    sources: zod_1.z.boolean().optional().describe('Include contract sources in the output'),
})
    .strict();
exports.inspectTool = {
    name: 'cannon_inspect',
    description: 'Runs "cannon inspect": prints the deployment data of a built package as JSON. It reads the local store and the registry, writes no files and needs no RPC endpoint.',
    inputSchema: inspectSchema,
    rpc: 'none',
    toArgs(input) {
        const args = ['inspect', input.packageRef, '--out', input.out];
        if (input.chainId !== undefined)
            args.push('--chain-id', String(input.chainId));
        if (input.sources)
            args.push('--sources');
        return args;
    },
};
const buildDryRunSchema = zod_1.z
    .object({
    cannonfile: freeString.describe('Path of the cannonfile to build'),
    settings: zod_1.z.array(setting).optional().describe('Settings as name=value'),
    chainId: chainId.optional().describe('Chain id of the chain to simulate against'),
    rpcUrl: rpcUrl.optional(),
    upgradeFrom: freeString.optional().describe('Package reference to upgrade from'),
})
    .strict();
exports.buildDryRunTool = {
    name: 'cannon_build_dry_run',
    description: 'Runs "cannon build --dry-run --impersonate-all": simulates a build of a cannonfile against a chain. Nothing is sent to the chain and nothing is published to a registry; it may write compiler output (out, cache) in the project directory. The output is text, not JSON.',
    inputSchema: buildDryRunSchema,
    rpc: 'required',
    toArgs(input, rpc) {
        const args = [
            'build',
            input.cannonfile,
            ...(input.settings ?? []),
            '--dry-run',
            '--impersonate-all',
            '--rpc-url',
            rpc ?? '',
        ];
        if (input.chainId !== undefined)
            args.push('--chain-id', String(input.chainId));
        if (input.upgradeFrom !== undefined)
            args.push('--upgrade-from', input.upgradeFrom);
        return args;
    },
};
const decodeSchema = zod_1.z
    .object({
    packageRef: freeString.describe('Package reference, name:version@preset'),
    data: hexData.describe('Transaction calldata or revert data as hex'),
    chainId: chainId.describe('Chain id of the package deployment'),
    rpcUrl: rpcUrl.optional(),
})
    .strict();
exports.decodeTool = {
    name: 'cannon_decode',
    description: 'Runs "cannon decode --json": decodes calldata against the ABIs of a package. It only reads. Status lines are printed before the JSON in the output.',
    inputSchema: decodeSchema,
    rpc: 'optional',
    toArgs(input, rpc) {
        const args = [
            'decode',
            input.packageRef,
            input.data,
            '--json',
            '--chain-id',
            String(input.chainId),
        ];
        if (rpc !== undefined)
            args.push('--rpc-url', rpc);
        return args;
    },
};
const traceSchema = zod_1.z
    .object({
    packageRef: freeString.describe('Package reference, name:version@preset'),
    data: hexData.describe('Transaction calldata as hex'),
    chainId: chainId.describe('Chain id of the package deployment'),
    rpcUrl: rpcUrl.optional(),
    from: address.optional().describe('Sender address of the simulated call'),
    to: address.optional().describe('Target address of the simulated call'),
    value: weiString.optional().describe('Value of the simulated call, in wei'),
    blockNumber: uint.optional().describe('Block number to simulate at'),
})
    .strict();
exports.traceTool = {
    name: 'cannon_trace',
    description: 'Runs "cannon trace --json": simulates a call against a chain and prints the decoded trace. Nothing is sent to the chain. Status lines are printed before the JSON in the output.',
    inputSchema: traceSchema,
    rpc: 'required',
    toArgs(input, rpc) {
        const args = [
            'trace',
            input.packageRef,
            input.data,
            '--json',
            '--chain-id',
            String(input.chainId),
            '--rpc-url',
            rpc ?? '',
        ];
        if (input.from !== undefined)
            args.push('--from', input.from);
        if (input.to !== undefined)
            args.push('--to', input.to);
        if (input.value !== undefined)
            args.push('--value', input.value);
        if (input.blockNumber !== undefined)
            args.push('--block-number', String(input.blockNumber));
        return args;
    },
};
exports.TOOLS = [
    exports.planTool,
    exports.inspectTool,
    exports.buildDryRunTool,
    exports.decodeTool,
    exports.traceTool,
];
//# sourceMappingURL=tools.js.map