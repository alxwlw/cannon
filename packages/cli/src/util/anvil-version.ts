import semver from 'semver';

export const MIN_ANVIL_VERSION = '1.0.0';

// Reads the x.y.z of `anvil --version`: the `Version:` line first, then the one-line output of anvil before 1.0.
export function parseAnvilVersion(output: string): string | null {
  const match = output.match(/Version:\s*v?(\d+\.\d+\.\d+)/) ?? output.match(/^anvil v?(\d+\.\d+\.\d+)/m);
  return match ? match[1] : null;
}

export function checkAnvilVersion(output: string): void {
  const version = parseAnvilVersion(output);

  if (!version) {
    const firstLine = output.trim().split('\n')[0];
    throw new Error(
      `Could not read the anvil version from 'anvil --version' output: "${firstLine}". Cannon needs anvil ${MIN_ANVIL_VERSION} or newer; run 'foundryup' to install it.`
    );
  }

  if (semver.lt(version, MIN_ANVIL_VERSION)) {
    throw new Error(
      `anvil ${version} is older than the minimum supported version ${MIN_ANVIL_VERSION}. Please run 'foundryup' to update.`
    );
  }
}
