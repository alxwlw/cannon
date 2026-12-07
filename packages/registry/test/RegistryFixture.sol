// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {CannonRegistry} from "../contracts/CannonRegistry.sol";
import {CannonSubscription} from "../contracts/CannonSubscription.sol";
import {MockERC20} from "../contracts/MockERC20.sol";
import {MockOptimismBridge} from "../contracts/MockOptimismBridge.sol";

// Mirrors the former hardhat bootstrap (bootstrap() and deployCannonRegistry()), in the same order
// and with the same arguments. The registry is used through a Proxy, as there.
abstract contract RegistryFixture is Test {
  // signer 0 of the hardhat network: the deployer, the proxy owner and the subscription vault
  address internal constant OWNER = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;

  address internal user2;
  address internal user3;
  MockOptimismBridge internal sendBridge;
  MockOptimismBridge internal recvBridge;
  MockERC20 internal token;
  CannonSubscription internal subscription;
  // the implementation behind the proxy; the registry address is the proxy
  CannonRegistry internal implementation;
  CannonRegistry internal registry;

  function setUp() public virtual {
    // the hardhat network ran with chainId 1
    vm.chainId(1);

    user2 = makeAddr("user2");
    user3 = makeAddr("user3");

    vm.startPrank(OWNER);

    sendBridge = new MockOptimismBridge();
    recvBridge = new MockOptimismBridge();
    token = new MockERC20();

    subscription = new CannonSubscription(address(token), OWNER);
    // a couple of plans which are nice to have around later
    subscription.registerPlan(86400, 10, 1, 30, 100, false);
    subscription.registerPlan(43200, 5, 1, 90, 50, true);

    implementation = new CannonRegistry(address(sendBridge), address(recvBridge), 1);
    // set on the implementation, not on the proxy: as in bootstrap.ts
    implementation.setSubscriptionAddress(address(subscription));

    // Proxy.sol is pinned to solc 0.8.17, so it cannot be imported into a 0.8.24 file
    address proxy = vm.deployCode("Proxy.sol:Proxy", abi.encode(address(implementation), OWNER));
    registry = CannonRegistry(proxy);

    token.approve(address(subscription), type(uint256).max);

    vm.stopPrank();
  }
}
