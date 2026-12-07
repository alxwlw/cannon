export function loadPackageJson(filepath: string): { name: string; version: string } {
  try {
    // oxlint-disable-next-line typescript/no-var-requires -- dynamic require of a path known only at run time; the eslint v5 rule set did not flag it
    return require(filepath);
  } catch (_) {
    return { name: '', version: '' };
  }
}
