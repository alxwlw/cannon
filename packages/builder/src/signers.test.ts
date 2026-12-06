import * as viem from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { makeFakeProvider } from '../test/fixtures';
import { createNonceManager, jsonRpc } from 'viem/nonce';
import { createJsonRpcSigner, createPrivateKeySigner, impersonateSigner, withNonceManager } from './signers';

const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as viem.Address;
const via = { chain: mainnet, transport: viem.custom({ request: async () => null }) };

describe('signers.ts', () => {
  it('derives the address of a private-key signer from the key', () => {
    const signer = createPrivateKeySigner(PRIVATE_KEY, via);
    expect(signer.address).toBe(privateKeyToAccount(PRIVATE_KEY).address);
    expect(signer.wallet.account?.address).toBe(signer.address);
    expect(signer.wallet.chain?.id).toBe(mainnet.id);
  });

  it('builds a json-rpc signer whose wallet sends from the address', () => {
    const signer = createJsonRpcSigner(ADDRESS, via);
    expect(signer.address).toBe(ADDRESS);
    expect(signer.wallet.account).toMatchObject({ type: 'json-rpc', address: ADDRESS });
  });

  it('impersonates and funds the address on the test node before handing out its signer', async () => {
    const client = makeFakeProvider();
    const signer = await impersonateSigner(client as unknown as viem.TestClient, ADDRESS);
    expect(client.impersonateAccount).toHaveBeenCalledWith({ address: ADDRESS });
    expect(client.setBalance).toHaveBeenCalledWith({ address: ADDRESS, value: viem.parseEther('10000') });
    expect(signer.wallet.account).toMatchObject({ type: 'json-rpc', address: ADDRESS });
  });

  describe('withNonceManager()', () => {
    const m = createNonceManager({ source: jsonRpc() });

    it('gives an unmanaged local account the manager without touching the original', () => {
      const s = {
        address: ADDRESS,
        wallet: viem.createWalletClient({
          account: privateKeyToAccount(PRIVATE_KEY),
          chain: mainnet,
          transport: via.transport,
        }),
      };
      const out = withNonceManager(s, m);
      expect(out.address).toBe(s.address);
      expect(out.wallet.account).toMatchObject({ type: 'local', address: s.wallet.account!.address });
      expect((out.wallet.account as viem.LocalAccount).nonceManager).toBe(m);
      expect((s.wallet.account as viem.LocalAccount).nonceManager).toBeUndefined();
    });

    it('leaves a signer with its own manager and a json-rpc signer as they are', () => {
      const own = createPrivateKeySigner(PRIVATE_KEY, via);
      const rpc = createJsonRpcSigner(ADDRESS, via);
      expect(withNonceManager(own, m)).toBe(own);
      expect(withNonceManager(rpc, m)).toBe(rpc);
    });
  });
});
