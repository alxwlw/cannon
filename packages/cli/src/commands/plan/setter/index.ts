import * as viem from 'viem';
import { shortError } from '../error';
import { PreparedCall, runCheck } from './check';
import { deriveCheck } from './derive';
import { HintsModule, makeRead } from '../hints';
import { ChainReader } from '../read';
import { CheckOutcome, RecordedEvents } from '../types';

export interface SetterCall {
  step: string;
  /** The contract the call went to; `name` is the row's target name. */
  target: { name: string; address: viem.Address; abi: viem.Abi };
  /** As the step states it (func by name or full signature, args as rendered) or as its transaction carried it. */
  call: { func: string; args: readonly unknown[] } | { data: viem.Hex };
  /** The events recorded for the call's transaction. */
  events: RecordedEvents;
}

/** What the check reads through. `WalkOptions` and the args of `checkOrphan` satisfy it as they are. */
export interface SetterSeams {
  reader: ChainReader;
  hints: HintsModule;
}

export type SetterVerdict =
  | { status: 'checked'; rule: string; outcome: CheckOutcome }
  | { status: 'unchecked'; detail: string }
  | { status: 'error'; detail: string };

/** The verdict and what the row shows: the target as given, the call as stated (func form) or decoded (data form). */
export interface SetterFinding {
  verdict: SetterVerdict;
  target: { name: string; address: viem.Address };
  call?: { func: string; args: readonly unknown[] };
}

/** Matches the way the builder picks the function: full signature (`f(uint256)`) or bare name, first match. */
function findSetter(abi: viem.Abi, func: string): viem.AbiFunction | undefined {
  const want = func.replace(/\s/g, '');
  return abi.find(
    (f): f is viem.AbiFunction =>
      f.type === 'function' &&
      (f.name === func ||
        viem.toFunctionSignature(f) === want ||
        `${f.name}(${f.inputs.map((i) => i.type).join(',')})` === want)
  );
}

/**
 * The arguments of a declared step as its contract received them: `build()` encodes the rendered args with
 * `encodeFunctionData`, so this does the same and decodes the call data back. A declared step and an orphan (whose
 * args are decoded from its transaction) then hand a hint the same shape. Throws when viem cannot encode them.
 */
function decodeArgs(setter: viem.AbiFunction, args: readonly unknown[]): readonly unknown[] {
  const abi: viem.Abi = [setter];
  const data = viem.encodeFunctionData({ abi, functionName: setter.name, args: [...args] });
  return viem.decodeFunctionData({ abi, data }).args ?? [];
}

/** Why a value a hint returned is not a check outcome (`CheckOutcome`), or null when its shape is one. */
function outcomeProblem(o: unknown): string | null {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return 'not an object';
  const { status, getter, slot } = o as Record<string, unknown>;
  if (status !== 'in-sync' && status !== 'drift' && status !== 'error') return 'status must be in-sync, drift or error';
  if (typeof getter !== 'string') return 'getter must be a string';
  if (slot) {
    const s = slot as Record<string, unknown>;
    const ok = typeof s === 'object' && [s.address, s.getter, s.keys].every((v) => typeof v === 'string');
    if (!ok) return 'slot must have string address, getter and keys';
  }
  return null;
}

/**
 * Checks one setter call, for a declared step and an orphan alike. Never throws: whatever cannot be resolved or
 * decoded is an `error` verdict, with the target the row shows.
 */
export async function checkSetter(c: SetterCall, seams: SetterSeams): Promise<SetterFinding> {
  const target = { name: c.target.name, address: c.target.address };
  try {
    return await check(c, seams, target);
  } catch (e) {
    return { verdict: { status: 'error', detail: shortError(e) }, target };
  }
}

async function check(c: SetterCall, seams: SetterSeams, target: SetterFinding['target']): Promise<SetterFinding> {
  const fail = (detail: string, call?: SetterFinding['call']): SetterFinding => ({
    verdict: { status: 'error', detail },
    target,
    ...(call ? { call } : {}),
  });
  let setter: viem.AbiFunction | undefined;
  let args: readonly unknown[];
  let call: { func: string; args: readonly unknown[] };
  if ('data' in c.call) {
    const selector = c.call.data.slice(0, 10).toLowerCase();
    setter = c.target.abi.find(
      (f): f is viem.AbiFunction => f.type === 'function' && viem.toFunctionSelector(f) === selector
    );
    if (!setter) return fail(`cannot decode input ${selector}`);
    try {
      args = viem.decodeFunctionData({ abi: [setter], data: `${selector}${c.call.data.slice(10)}` as viem.Hex }).args ?? [];
    } catch (e) {
      return fail(`input: ${shortError(e)}`);
    }
    call = { func: setter.name, args };
  } else {
    const stated = c.call;
    setter = findSetter(c.target.abi, stated.func);
    if (!setter) return fail(`setter ${stated.func} not in ABI`, { func: stated.func, args: stated.args });
    call = { func: setter.name, args: stated.args };
    try {
      args = decodeArgs(setter, stated.args);
    } catch (e) {
      return fail(`args: ${shortError(e)}`, call);
    }
  }
  return { verdict: await verdictOf(c, seams, setter, args), target, call };
}

/** Precedence: a hint for the setter (a `null` outcome falls through), then the getter derived from the ABI, else nothing to compare. */
async function verdictOf(
  c: SetterCall,
  { reader, hints }: SetterSeams,
  setter: viem.AbiFunction,
  args: readonly unknown[]
): Promise<SetterVerdict> {
  const name = setter.name;
  const prepared: PreparedCall = {
    step: c.step,
    setter,
    args: [...args],
    address: c.target.address,
    abi: c.target.abi,
    events: c.events,
  };
  // an own key only: a setter named `toString` must not find Object.prototype.toString
  const hint = hints.checks && Object.prototype.hasOwnProperty.call(hints.checks, name) ? hints.checks[name] : null;
  if (hint) {
    let outcome: CheckOutcome | null;
    try {
      outcome = await hint({ ...prepared, args: [...prepared.args], read: makeRead(reader) });
    } catch (e) {
      return { status: 'error', detail: `hint ${name}: ${shortError(e)}` };
    }
    if (outcome) {
      const problem = outcomeProblem(outcome);
      if (problem) return { status: 'error', detail: `hint ${name}: not a check outcome: ${problem}` };
      return { status: 'checked', rule: `hint:${name}`, outcome };
    }
  }
  const check = deriveCheck(setter, prepared.abi);
  if (!check) return { status: 'unchecked', detail: 'no derivable getter' };
  return {
    status: 'checked',
    rule: check.rule,
    outcome: await runCheck(check, prepared, reader),
  };
}
