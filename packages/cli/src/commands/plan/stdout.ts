/** Sends what is written to stdout to stderr; the returned function puts stdout back. */
export function divertStdout(): () => void {
  const write = process.stdout.write;
  process.stdout.write = ((...args: unknown[]) =>
    (process.stderr.write as (...a: unknown[]) => boolean).apply(process.stderr, args)) as typeof write;
  return () => {
    process.stdout.write = write;
  };
}
