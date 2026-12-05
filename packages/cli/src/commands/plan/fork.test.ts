import http from 'node:http';
import net from 'node:net';
import * as viem from 'viem';
import { spawnAnvil } from './__fixtures__/anvil';
import { fixtureClients } from './__fixtures__/record';
import { forkAt } from './fork';

const CHAIN_ID = 13370;
const X: viem.Address = '0x00000000000000000000000000000000000000a1';
const IMPERSONATED: viem.Address = '0x00000000000000000000000000000000000000b2';

describe('forkAt', () => {
  let live: { url: string; stop(): Promise<void> };
  let clients: ReturnType<typeof fixtureClients>;
  const open: Array<{ close(): Promise<void> }> = [];

  const sendTo = async (value: bigint) => {
    const hash = await clients.wallet.sendTransaction({ to: X, value });
    const receipt = await clients.pub.waitForTransactionReceipt({ hash });
    return receipt.blockNumber;
  };

  // an upstream in front of the live anvil that answers `eth_getBalance` with 429 once `failBalance()` is called; before
  // that it forwards, because a fork cannot start while it fails (anvil reads the precompile accounts at start). Like a
  // public RPC it does not know `eth_getAccountInfo`, the anvil-only call a forking anvil tries first: when it
  // answered, the fork would not wait for the failing `eth_getBalance` and the read would not fail.
  const upstream = async () => {
    let failing = false;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', async () => {
        // a request cut off by the fork's own shutdown arrives without a body
        if (!body) return void res.writeHead(400).end();
        const parsed = JSON.parse(body);
        if (failing && [parsed].flat().some((r: { method: string }) => r.method === 'eth_getBalance')) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end('{"jsonrpc":"2.0","id":null,"error":{"code":-32005,"message":"Rate limit exceeded"}}');
          return;
        }
        if ([parsed].flat().some((r: { method: string }) => r.method === 'eth_getAccountInfo')) {
          const unknown = (r: { id: number }) => ({
            jsonrpc: '2.0',
            id: r.id,
            error: { code: -32601, message: 'no method' },
          });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(unknown) : unknown(parsed)));
          return;
        }
        const forwarded = await fetch(live.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(await forwarded.text());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${port}`,
      failBalance: () => {
        failing = true;
      },
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    };
  };

  const forkOf = async (url: string, block: bigint) => {
    const fork = await forkAt(url, { chainId: CHAIN_ID, block });
    open.push(fork);
    return fork;
  };

  beforeAll(async () => {
    live = await spawnAnvil({ chainId: CHAIN_ID });
    clients = fixtureClients(live.url, CHAIN_ID);
  });

  afterAll(async () => {
    await Promise.all(open.map((f) => f.close()));
    await live.stop();
  });

  it('reads the chain as of the pinned block', async () => {
    const b1 = await sendTo(1000n);
    const atB1 = await clients.pub.getBalance({ address: X, blockNumber: b1 });
    await sendTo(5n);

    const fork = await forkOf(live.url, b1);
    expect(atB1).toBe(1000n);
    expect(await fork.client.getBalance({ address: X })).toBe(atB1);
    expect(await fork.client.getChainId()).toBe(CHAIN_ID);
  }, 60_000);

  it('sends nothing to the live chain', async () => {
    const head = await clients.pub.getBlockNumber();
    const nonce = await clients.pub.getTransactionCount({ address: clients.wallet.account.address });
    const fork = await forkOf(live.url, head);

    await fork.client.impersonateAccount({ address: IMPERSONATED });
    await fork.client.setBalance({ address: IMPERSONATED, value: viem.parseEther('1') });
    const hash = await fork.client.sendTransaction({ account: IMPERSONATED, chain: null, to: X, value: 1n });
    const receipt = await fork.client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe('success');
    // a signed send of the fixture account lands on the fork only
    const own = await fork.client.sendTransaction({ account: clients.wallet.account, chain: null, to: X, value: 1n });
    await fork.client.waitForTransactionReceipt({ hash: own });
    expect(await fork.client.getTransactionCount({ address: clients.wallet.account.address })).toBe(nonce + 1);

    expect(await clients.pub.getBlockNumber()).toBe(head);
    expect(await clients.pub.getTransactionCount({ address: clients.wallet.account.address })).toBe(nonce);
  }, 60_000);

  it('counts upstream reads that failed on the transport', async () => {
    const head = await clients.pub.getBlockNumber();
    const failing = await upstream();
    const healthy = await upstream();
    try {
      const bad = await forkOf(failing.url, head);
      failing.failBalance();
      const fresh: viem.Address = '0x00000000000000000000000000000000000000c3';
      await expect(bad.client.getBalance({ address: fresh })).rejects.toBeDefined();
      expect(bad.transportFailures()).toBeGreaterThanOrEqual(1);

      const good = await forkOf(healthy.url, head);
      expect(await good.client.getBalance({ address: fresh })).toBe(0n);
      expect(good.transportFailures()).toBe(0);
    } finally {
      await failing.close();
      await healthy.close();
    }
  }, 120_000);

  it('close stops the node and the proxy', async () => {
    const head = await clients.pub.getBlockNumber();
    const fork = await forkOf(live.url, head);
    const proxyPort = await proxyPortOf(fork.client);
    expect(await canConnect(proxyPort)).toBe(true);

    await fork.close();
    await expect(fork.client.getChainId()).rejects.toBeDefined();
    expect(await canConnect(proxyPort)).toBe(false);
    await expect(fork.close()).resolves.toBeUndefined();
  }, 60_000);
});

// anvil reports where it forks from through `anvil_nodeInfo`
async function proxyPortOf(client: viem.TestClient): Promise<number> {
  const info = (await (client as any).request({ method: 'anvil_nodeInfo' })) as { forkConfig: { forkUrl: string } };
  return Number(new URL(info.forkConfig.forkUrl).port);
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}
