// Adapter of the step tests to the scripted node of `broadcast.test.harness.ts`. Not a test file (jest picks up only
// `*.test.ts`) and, unlike `utils.test.helper.ts`, it mocks nothing: steps run against the real runtime.
import { Harness, runtimeFor } from '../broadcast.test.harness';
import type { ChainBuilderContext, ChainBuilderRuntimeInfo } from '../types';

export const fakeCtx = {
  settings: {
    a: 'a',
    b: 'b',
    c: 'c',
    d: 'd',
    gasLimit: '20000',
  },
  contracts: {},
  txns: {},
  extras: {},
  imports: {},
  chainId: 1234,
  package: {},
  timestamp: '1234123412',
} as unknown as ChainBuilderContext;

// the runtime wraps the signer getters with a nonce manager, so a test keeps the jest.fn it handed in
export function stepRuntime(h: Harness, info: Partial<ChainBuilderRuntimeInfo> = {}) {
  const getSigner = jest.fn(async () => h.signer);
  const getDefaultSigner = jest.fn(async () => h.signer);
  const runtime = runtimeFor(h, false, { getSigner, getDefaultSigner, ...info });
  return { runtime, getSigner, getDefaultSigner };
}
