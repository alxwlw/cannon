import { z } from 'zod';
export declare const TOOL_NAMES: readonly ["cannon_plan", "cannon_inspect", "cannon_build_dry_run", "cannon_decode", "cannon_trace"];
export type ToolName = (typeof TOOL_NAMES)[number];
export interface ToolDef<S extends z.ZodObject = z.ZodObject> {
    name: ToolName;
    description: string;
    inputSchema: S;
    rpc: 'required' | 'optional' | 'none';
    toArgs(input: z.infer<S>, rpcUrl: string | undefined): string[];
}
declare const planSchema: z.ZodObject<{
    packageRef: z.ZodString;
    chainId: z.ZodOptional<z.ZodNumber>;
    rpcUrl: z.ZodOptional<z.ZodString>;
    cannonfile: z.ZodOptional<z.ZodString>;
    block: z.ZodOptional<z.ZodNumber>;
    depth: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export declare const planTool: ToolDef<typeof planSchema>;
declare const inspectSchema: z.ZodObject<{
    packageRef: z.ZodString;
    chainId: z.ZodOptional<z.ZodNumber>;
    out: z.ZodDefault<z.ZodEnum<{
        "deploy-json": "deploy-json";
        "misc-json": "misc-json";
        "artifact-json": "artifact-json";
    }>>;
    sources: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strict>;
export declare const inspectTool: ToolDef<typeof inspectSchema>;
declare const buildDryRunSchema: z.ZodObject<{
    cannonfile: z.ZodString;
    settings: z.ZodOptional<z.ZodArray<z.ZodString>>;
    chainId: z.ZodOptional<z.ZodNumber>;
    rpcUrl: z.ZodOptional<z.ZodString>;
    upgradeFrom: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export declare const buildDryRunTool: ToolDef<typeof buildDryRunSchema>;
declare const decodeSchema: z.ZodObject<{
    packageRef: z.ZodString;
    data: z.ZodString;
    chainId: z.ZodNumber;
    rpcUrl: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
export declare const decodeTool: ToolDef<typeof decodeSchema>;
declare const traceSchema: z.ZodObject<{
    packageRef: z.ZodString;
    data: z.ZodString;
    chainId: z.ZodNumber;
    rpcUrl: z.ZodOptional<z.ZodString>;
    from: z.ZodOptional<z.ZodString>;
    to: z.ZodOptional<z.ZodString>;
    value: z.ZodOptional<z.ZodString>;
    blockNumber: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export declare const traceTool: ToolDef<typeof traceSchema>;
export declare const TOOLS: readonly ToolDef[];
export {};
