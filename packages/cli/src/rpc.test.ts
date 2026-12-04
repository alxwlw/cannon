import { checkAnvilVersion, MIN_ANVIL_VERSION } from './rpc';

jest.mock('./helpers');

const V1_10_NO_TIMESTAMP =
  'anvil Version: 1.10.0\nCommit SHA: 083e22994195d6a7e3ad3104d0b57f478c9b9062\nBuild Profile: build\n';
const V1_10_FULL =
  'anvil Version: 1.10.0\nCommit SHA: 083e22994195d6a7e3ad3104d0b57f478c9b9062\nBuild Timestamp: 2026-11-19T15:37:35.100584945Z (1795102655)\nBuild Profile: build\n';
const V1_0_STABLE =
  'anvil Version: 1.0.0-stable\nCommit SHA: 1234567\nBuild Timestamp: 2025-02-13T10:00:00.000000000Z (1739440800)\nBuild Profile: maxperf\n';
const V1_3_NIGHTLY = 'anvil Version: 1.3.5-nightly\nCommit SHA: abcdef0\nBuild Profile: maxperf\n';
const V0_3_NIGHTLY =
  'anvil Version: 0.3.0-nightly\nCommit SHA: abcdef0\nBuild Timestamp: 2024-12-01T00:00:00.000000000Z (1733011200)\nBuild Profile: maxperf\n';
const LEGACY_0_2 = 'anvil 0.2.0 (5be158b 2023-06-04T00:16:13.123456789Z)\n';

describe('checkAnvilVersion', () => {
  it('has a 1.0.0 minimum', () => {
    expect(MIN_ANVIL_VERSION).toBe('1.0.0');
  });

  it.each([
    ['1.10.0 without a timestamp', V1_10_NO_TIMESTAMP],
    ['1.10.0 with a timestamp', V1_10_FULL],
    ['1.0.0-stable', V1_0_STABLE],
    ['1.3.5-nightly', V1_3_NIGHTLY],
  ])('accepts %s', (_name, output) => {
    expect(() => checkAnvilVersion(output)).not.toThrow();
  });

  it('rejects 0.3.0-nightly with the version it read', () => {
    expect(() => checkAnvilVersion(V0_3_NIGHTLY)).toThrow(
      "anvil 0.3.0 is older than the minimum supported version 1.0.0. Please run 'foundryup' to update."
    );
  });

  it('rejects the legacy one-line output of anvil 0.2.0', () => {
    expect(() => checkAnvilVersion(LEGACY_0_2)).toThrow('anvil 0.2.0 is older than the minimum supported version 1.0.0');
  });

  it('reports an empty output as unreadable', () => {
    expect(() => checkAnvilVersion('')).toThrow('Could not read the anvil version');
    expect(() => checkAnvilVersion('')).not.toThrow(TypeError);
  });

  it('quotes the first line of an output it cannot parse', () => {
    expect(() => checkAnvilVersion('bash: anvil: command not found\n')).toThrow('output: "bash: anvil: command not found"');
    expect(() => checkAnvilVersion('bash: anvil: command not found\n')).not.toThrow(TypeError);
  });
});

describe('versionCheck', () => {
  // _.once keeps its latch at module level, so each test loads a fresh copy of rpc and helpers.
  function loadVersionCheck() {
    let loaded!: { versionCheck: () => Promise<void>; execPromise: jest.Mock };
    jest.isolateModules(() => {
      const rpc = jest.requireActual<typeof import('./rpc')>('./rpc');
      const helpers = jest.requireMock<typeof import('./helpers')>('./helpers');
      loaded = { versionCheck: rpc.versionCheck, execPromise: jest.mocked(helpers.execPromise) };
    });
    return loaded;
  }

  it('rejects when anvil --version reports a version below the minimum', async () => {
    const { versionCheck, execPromise } = loadVersionCheck();
    execPromise.mockResolvedValue(V0_3_NIGHTLY);

    await expect(versionCheck()).rejects.toThrow(
      "anvil 0.3.0 is older than the minimum supported version 1.0.0. Please run 'foundryup' to update."
    );
    expect(execPromise).toHaveBeenCalledWith('anvil --version');
  });

  it('resolves when anvil --version reports a supported version', async () => {
    const { versionCheck, execPromise } = loadVersionCheck();
    execPromise.mockResolvedValue(V1_10_FULL);

    await expect(versionCheck()).resolves.toBeUndefined();
    expect(execPromise).toHaveBeenCalledWith('anvil --version');
  });
});
