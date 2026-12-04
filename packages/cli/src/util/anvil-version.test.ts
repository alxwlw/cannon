import { spawnSync } from 'child_process';
import prompts from 'prompts';
import { ensureFoundryCompatibility } from '../helpers';
import { parseAnvilVersion } from './anvil-version';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawnSync: jest.fn(),
  exec: jest.fn((_command: string, cb: (error: Error | null, stdout: string) => void) => cb(null, '')),
}));
jest.mock('prompts', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('./console', () => ({ ...jest.requireActual('./console'), logSpinner: jest.fn() }));

const spawnSyncMock = jest.mocked(spawnSync);
const promptsMock = jest.mocked(prompts);

function anvilPrints(stdout: string) {
  spawnSyncMock.mockReturnValue({ stdout: Buffer.from(stdout) } as ReturnType<typeof spawnSync>);
}

describe('parseAnvilVersion', () => {
  it('reads the Version line of anvil 1.x', () => {
    expect(parseAnvilVersion('anvil Version: 1.10.0\nCommit SHA: abc\n')).toBe('1.10.0');
  });

  it('drops the suffix', () => {
    expect(parseAnvilVersion('anvil Version: 1.0.0-stable\n')).toBe('1.0.0');
  });

  it('reads the one-line output of anvil before 1.0', () => {
    expect(parseAnvilVersion('anvil 0.2.0 (abc123 2024-01-01T00:00:00.000000000Z)\n')).toBe('0.2.0');
  });

  it('returns null for unreadable output', () => {
    expect(parseAnvilVersion('')).toBeNull();
    expect(parseAnvilVersion('garbage')).toBeNull();
  });
});

describe('ensureFoundryCompatibility', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    promptsMock.mockResolvedValue({ confirmation: true });
  });

  it('asks for a newer Foundry when anvil is older than the minimum', async () => {
    anvilPrints('anvil Version: 0.3.0-nightly\nCommit SHA: abc\nBuild Timestamp: 2025-01-01T00:00:00.000000000Z\n');
    await ensureFoundryCompatibility();
    expect(promptsMock).toHaveBeenCalledTimes(1);
    expect(promptsMock.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('newer version of Foundry') });
  });

  it('asks for a newer Foundry when the version cannot be read', async () => {
    anvilPrints('garbage');
    await ensureFoundryCompatibility();
    expect(promptsMock.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('newer version of Foundry') });
  });

  it('asks nothing for anvil 1.10.0 without a Build Timestamp', async () => {
    anvilPrints('anvil Version: 1.10.0\nCommit SHA: abc\n');
    await ensureFoundryCompatibility();
    expect(promptsMock).not.toHaveBeenCalled();
  });

  it('asks to install Foundry when anvil cannot be run', async () => {
    spawnSyncMock.mockImplementation(() => {
      throw new Error('spawn anvil ENOENT');
    });
    await ensureFoundryCompatibility();
    expect(promptsMock).toHaveBeenCalledTimes(1);
    expect(promptsMock.mock.calls[0][0]).toMatchObject({ message: expect.stringContaining('requires Foundry. Install') });
  });
});
