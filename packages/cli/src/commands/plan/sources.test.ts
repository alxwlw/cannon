import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fixture from './__fixtures__/PlanFixture.json';
import { foundryArtifact } from './sources';

describe('foundryArtifact', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-foundry-'));
  });

  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('reads the out/ of the forge project around the cannonfile', async () => {
    await fs.writeFile(path.join(dir, 'foundry.toml'), '[profile.default]\nout = "out"\n');
    await fs.mkdir(path.join(dir, 'out', 'PlanFixture.sol'), { recursive: true });
    // the fixture is a ContractArtifact; forge writes the same contract as this
    const forgeOutput = {
      abi: fixture.abi,
      bytecode: { object: fixture.bytecode, linkReferences: {} },
      deployedBytecode: { object: fixture.deployedBytecode },
      metadata: { settings: { compilationTarget: { 'src/PlanFixture.sol': 'PlanFixture' } } },
    };
    await fs.writeFile(path.join(dir, 'out', 'PlanFixture.sol', 'PlanFixture.json'), JSON.stringify(forgeOutput));
    await fs.mkdir(path.join(dir, 'sub'));
    await fs.writeFile(path.join(dir, 'sub', 'cannonfile.toml'), 'name = "x"\nversion = "1"\n');

    const artifact = await foundryArtifact('PlanFixture', path.join(dir, 'sub', 'cannonfile.toml'));
    expect(artifact.deployedBytecode).toBe(fixture.deployedBytecode);
    expect([artifact.contractName, artifact.sourceName, artifact.bytecode]).toEqual([
      'PlanFixture',
      'src/PlanFixture.sol',
      fixture.bytecode,
    ]);
  });
});
