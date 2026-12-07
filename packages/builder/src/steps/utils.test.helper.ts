import { makeFakeProvider } from '../../test/fixtures';
import { ChainBuilderRuntime } from '../runtime';
import { fakeCtx } from './step.test.harness';

jest.mock('../runtime');

// the clone and pull tests take `fakeCtx` from here
export { fakeCtx };

export const fakeRuntime = new ChainBuilderRuntime({} as any, null as any, {});

// todo: may not be enough
(fakeRuntime as any).provider = makeFakeProvider();

(fakeRuntime.getArtifact as any) = jest.fn().mockResolvedValue(null);
