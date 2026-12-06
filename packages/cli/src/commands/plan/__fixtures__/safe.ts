import * as viem from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import SafeArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/Safe.sol/Safe.json';
import FactoryArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/proxies/SafeProxyFactory.sol/SafeProxyFactory.json';
import MultiSendCallOnlyArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/libraries/MultiSendCallOnly.sol/MultiSendCallOnly.json';
import HandlerArtifact from '@safe-global/safe-contracts/build/artifacts/contracts/handler/CompatibilityFallbackHandler.sol/CompatibilityFallbackHandler.json';
import { multiSendCandidates } from '../safe/abi';
import { FIXTURE_ACCOUNT } from './record';

const MNEMONIC = 'test test test test test test test test test test test junk';

/** Test-only. Owners of the test Safes: accounts 1…4 of the anvil mnemonic. Account 0 is `FIXTURE_ACCOUNT`, it pays for gas. */
export const SAFE_OWNERS: viem.HDAccount[] = [1, 2, 3, 4].map((addressIndex) =>
  mnemonicToAccount(MNEMONIC, { addressIndex })
);

// canonical addresses of Safe 1.4.1 (safe-deployments 1.37.68)
export const SAFE_141_SINGLETON: viem.Address = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
export const SAFE_141_FACTORY: viem.Address = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
export const SAFE_141_FALLBACK_HANDLER: viem.Address = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99';

const SETUP_ABI = viem.parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
] as const);
const FACTORY_ABI = viem.parseAbi([
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
  'event ProxyCreation(address indexed proxy, address singleton)',
] as const);

function client(url: string) {
  return viem.createWalletClient({ account: FIXTURE_ACCOUNT, transport: viem.http(url) }).extend(viem.publicActions);
}

/** Test-only. Puts the runtime code of Safe 1.4.1, its factory, `MultiSendCallOnly` and the fallback handler at their canonical addresses. */
export async function installSafe141(url: string): Promise<void> {
  const c = client(url);
  const code: [viem.Address, string][] = [
    [SAFE_141_SINGLETON, SafeArtifact.deployedBytecode],
    [SAFE_141_FACTORY, FactoryArtifact.deployedBytecode],
    [multiSendCandidates('1.4.1')[0], MultiSendCallOnlyArtifact.deployedBytecode],
    [SAFE_141_FALLBACK_HANDLER, HandlerArtifact.deployedBytecode],
  ];
  for (const [address, bytecode] of code) {
    await c.request({ method: 'anvil_setCode', params: [address, bytecode as viem.Hex] } as never);
  }
}

/** Test-only. A Safe proxy of the 1.4.1 singleton, created by `FIXTURE_ACCOUNT`; the address is from `ProxyCreation`. */
export async function deploySafe(
  url: string,
  a: { owners: viem.Address[]; threshold: number; fallbackHandler?: viem.Address; saltNonce?: bigint }
): Promise<viem.Address> {
  const c = client(url);
  const initializer = viem.encodeFunctionData({
    abi: SETUP_ABI,
    functionName: 'setup',
    args: [
      a.owners,
      BigInt(a.threshold),
      viem.zeroAddress,
      '0x',
      a.fallbackHandler ?? viem.zeroAddress,
      viem.zeroAddress,
      0n,
      viem.zeroAddress,
    ],
  });
  const hash = await c.writeContract({
    chain: null,
    address: SAFE_141_FACTORY,
    abi: FACTORY_ABI,
    functionName: 'createProxyWithNonce',
    args: [SAFE_141_SINGLETON, initializer, a.saltNonce ?? 0n],
  });
  const receipt = await c.waitForTransactionReceipt({ hash });
  const events = viem.parseEventLogs({ abi: FACTORY_ABI, eventName: 'ProxyCreation', logs: receipt.logs });
  if (events.length !== 1) throw new Error(`expected one ProxyCreation event, got ${events.length}`);
  return events[0].args.proxy;
}
