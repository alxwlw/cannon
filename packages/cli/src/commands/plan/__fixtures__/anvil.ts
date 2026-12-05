import { spawn } from 'node:child_process';

/**
 * Test-only. An anvil of its own process, outside the `runRpc` singleton: `runRpc` keeps one node per process and kills
 * the previous one on the next call, so a live chain started through it would die when a fork starts.
 */
export function spawnAnvil(o: { chainId: number }): Promise<{ url: string; stop(): Promise<void> }> {
  return new Promise((resolve, reject) => {
    const child = spawn('anvil', ['--port', '0', '--chain-id', String(o.chainId)]);
    let listening = false;
    const stop = () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null || child.signalCode !== null) return done();
        child.once('close', () => done());
        child.kill();
      });
    child.once('error', reject);
    child.once('exit', () => {
      if (!listening) reject(new Error('anvil exited before it listened'));
    });
    child.stderr.resume();
    child.stdout.on('data', (chunk) => {
      const m = chunk.toString('utf8').match(/Listening on (.*)/);
      if (m && !listening) {
        listening = true;
        resolve({ url: `http://${m[1].trim()}`, stop });
      }
    });
  });
}
