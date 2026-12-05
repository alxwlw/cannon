import * as viem from 'viem';
import { ChainArtifacts, ChainBuilderContext } from '@usecannon/builder';
import { shortError } from './error';
import { HintsModule, isSkipped } from './hints';
import { kindOf } from './kind';
import { ChainReader } from './read';
import { Finding, OrphanVerdict, Subject } from './rows';
import { RecordedEvents } from './types';
import { checkSetter } from './setter';

type Found = { name: string; abi: viem.Abi };
type ContractsOf = {
  contracts?: Record<string, { address: viem.Address; abi: viem.Abi }>;
  imports?: Record<string, ContractsOf>;
};

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function collect(node: ContractsOf, address: viem.Address, out: Found[]): Found[] {
  for (const [name, c] of Object.entries(node.contracts || {})) {
    if (sameAddress(c.address, address)) out.push({ name, abi: c.abi });
  }
  for (const child of Object.values(node.imports || {})) collect(child, address, out);
  return out;
}

/**
 * Every contract the package recorded at the address: its own first, then its imports', recursively. One address
 * may carry several: a proxy is recorded bare and again under the ABI of the implementation it routes to.
 */
export function findContractsByAddress(ctx: ChainBuilderContext, address: viem.Address): Found[] {
  return collect(ctx as ContractsOf, address, []);
}

export async function checkOrphan(a: {
  pkg: string;
  step: string;
  artifacts: ChainArtifacts;
  ctx: ChainBuilderContext;
  reader: ChainReader;
  hints: HintsModule;
}): Promise<Finding[]> {
  const found = (verdict: OrphanVerdict, subject: Subject = {}): Finding => ({
    of: 'orphan',
    pkg: a.pkg,
    step: a.step,
    verdict,
    ...subject,
  });
  const unchecked = (detail?: string) => found({ status: 'unchecked', ...(detail ? { detail } : {}) });

  if (isSkipped(a.hints, a.step)) return [found({ status: 'skipped' })];
  if (kindOf(a.step) !== 'invoke') return [unchecked()];

  const txns = Object.values(a.artifacts.txns || {});
  if (!txns.length) return [unchecked('no recorded transactions')];

  const rows: Finding[] = [];
  for (const txn of txns) {
    if (!txn.hash) {
      rows.push(unchecked('transaction has no recorded hash'));
      continue;
    }
    rows.push(await checkTxn(txn));
  }
  return rows;

  async function checkTxn(txn: { hash: string; events?: RecordedEvents }): Promise<Finding> {
    const fail = (detail: string, subject: Subject = {}) => found({ status: 'error', detail }, subject);
    try {
      const tx = await a.reader.getTransaction(txn.hash as viem.Hex);
      // a node may return `to` in lower case; the report carries checksummed addresses
      const to = tx.to ? viem.getAddress(tx.to) : null;
      const candidates = to ? findContractsByAddress(a.ctx, to) : [];
      if (!to || !candidates.length) {
        return fail(`target ${to ?? '(contract creation)'} is not a contract of this package`);
      }

      // the first contract at that address whose ABI has the called function
      const selector = tx.input.slice(0, 10).toLowerCase();
      const hasSelector = (f: viem.Abi[number]): f is viem.AbiFunction =>
        f.type === 'function' && viem.toFunctionSelector(f) === selector;
      const target = candidates.find((c) => c.abi.some(hasSelector));
      const setter = target?.abi.find(hasSelector);
      if (!target || !setter) {
        return fail(`cannot decode input ${selector} against ${candidates.map((c) => c.name).join(', ')}`);
      }
      const decoded = viem.decodeFunctionData({ abi: [setter], data: tx.input });
      const args = [...(decoded.args || [])];
      const withTarget = {
        target: { name: target.name, address: to },
        call: { func: setter.name, args },
      };

      const verdict = await checkSetter({
        step: a.step,
        setter,
        abi: target.abi,
        address: to,
        args,
        events: txn.events || {},
        reader: a.reader,
        hints: a.hints,
      });
      if (verdict.status === 'error') return fail(verdict.detail, withTarget);
      if (verdict.status === 'unchecked') {
        return found({ status: 'unchecked', detail: verdict.detail }, withTarget);
      }
      return found({ status: 'checked', rule: verdict.rule, outcome: verdict.outcome }, withTarget);
    } catch (e) {
      return fail(shortError(e));
    }
  }
}
