import * as viem from 'viem';
import { warnSpinner } from './console';
import { printBroadcastRetry } from './broadcast-retry';

jest.mock('./console');

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, '');

function printed(): string {
  expect(warnSpinner).toHaveBeenCalledTimes(1);
  return stripAnsi((warnSpinner as jest.Mock).mock.calls[0][0]);
}

describe('printBroadcastRetry()', () => {
  beforeEach(() => jest.clearAllMocks());

  it('prints the attempt and the reason', () => {
    printBroadcastRetry(1, 4, new Error('rpc glitch'));
    expect(printed()).toContain('Transaction broadcast failed (attempt 1/4), retrying: Error: rpc glitch');
  });

  it('prints the short message of a viem error', () => {
    printBroadcastRetry(2, 3, new viem.BaseError('short', { details: 'long details' }));
    const line = printed();
    expect(line).toContain('(attempt 2/3), retrying: short');
    expect(line).not.toContain('long details');
  });

  it('indents by depth', () => {
    printBroadcastRetry(2, 4, new Error('x'), 1);
    expect(printed().startsWith('    ⚠️')).toBe(true);
  });

  it('does not indent without a depth', () => {
    printBroadcastRetry(1, 2, new Error('x'));
    expect(printed().startsWith('  ⚠️')).toBe(true);
  });
});
