import http from 'node:http';
import * as viem from 'viem';
import { getProvider, runRpc } from '../../rpc';
import { isTransportError, RPC_RETRY } from './read';
import { divertStdout } from './stdout';

/** A local anvil fork of the live chain, and what the fork read from upstream. */
export interface Fork {
  /** The anvil node of the fork: public, test and wallet actions, all on the local fork. */
  client: viem.PublicClient & viem.TestClient & viem.WalletClient;
  /** Reads the fork made of the upstream RPC that failed on the transport after retries. */
  transportFailures(): number;
  /** Stops the node and the proxy; safe to call twice. */
  close(): Promise<void>;
}

type JsonRpcRequest = { id?: unknown; method: string; params?: unknown };

/**
 * A local HTTP proxy between anvil and the upstream RPC. anvil gets the upstream through it so that a read that fails
 * on the transport is counted here: anvil itself only passes the failure on as an error of the read. The proxy is
 * ours, not `createProviderProxy` of `rpc.ts`, because that one never closes its server and the command would not exit.
 */
async function startUpstreamProxy(rpcUrl: string): Promise<{
  url: string;
  transportFailures(): number;
  close(): Promise<void>;
}> {
  const upstream = viem.createClient({ transport: viem.http(rpcUrl, { ...RPC_RETRY, timeout: 60000 }) });
  let failures = 0;

  const answer = async (req: JsonRpcRequest) => {
    try {
      const result = await upstream.request({ method: req.method, params: req.params } as any);
      return { jsonrpc: '2.0', id: req.id, result };
    } catch (e: any) {
      if (isTransportError(e)) failures++;
      // -32603 and not the upstream's own rate-limit code: anvil retries on that one, and the failure would be hidden
      const code = !isTransportError(e) && typeof e?.code === 'number' ? e.code : -32603;
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code, message: String(e?.shortMessage ?? e?.message ?? e), data: e?.data },
      };
    }
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('error', () => res.destroy());
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', async () => {
      res.setHeader('Content-Type', 'application/json');
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const reply = Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body);
        res.writeHead(200);
        res.end(JSON.stringify(reply));
      } catch (e: any) {
        res.writeHead(400);
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: String(e?.message ?? e) } }));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    transportFailures: () => failures,
    close: () =>
      new Promise<void>((resolve) => {
        if (!server.listening) return resolve();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** An anvil fork of the chain at `rpcUrl`, pinned at `at.block`, on chain id `at.chainId`. */
export async function forkAt(rpcUrl: string, at: { chainId: number; block: bigint }): Promise<Fork> {
  const proxy = await startUpstreamProxy(rpcUrl);
  let node: Awaited<ReturnType<typeof runRpc>>;
  // `runRpc` logs the URL of the node on stdout as it starts: a report printed to stdout would follow that line
  const restore = divertStdout();
  try {
    node = await runRpc({ port: 0, chainId: at.chainId, forkUrl: proxy.url, forkBlockNumber: Number(at.block) });
  } catch (e) {
    await proxy.close();
    throw e;
  } finally {
    restore();
  }
  // The client of `runRpc` polls every 4 s, and viem keeps the timer of the last receipt wait: the process would stay up
  // 4 s past its work. viem binds the actions to the client they are made on, so the interval is set on a client of our own.
  const base = getProvider(node)!;
  const client = viem
    .createTestClient({
      mode: 'anvil',
      chain: base.chain,
      transport: viem.http(node.host, { timeout: 180000 }),
      pollingInterval: 50,
    })
    .extend(viem.publicActions)
    .extend(viem.walletActions) as Fork['client'];

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      if (node.exitCode === null && node.signalCode === null) {
        await new Promise<void>((resolve) => {
          node.once('close', () => resolve());
          node.kill();
        });
      }
      await proxy.close();
    })());

  return { client, transportFailures: proxy.transportFailures, close };
}
