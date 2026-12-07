// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {OwnedUpgradable} from "../contracts/OwnedUpgradable.sol";

// Pins the build to the former hardhat output. Proxy.sol is pinned to 0.8.17, so this
// 0.8.24 test cannot import it: it is read from the build output by name instead.
contract BytecodeTest is Test {
  bytes32 internal constant PROXY_CREATION_CODE_HASH =
    0xef953c017133bab6b0b942dbdc1bd58b918da4c734bb4acfc6fa23c3e6647fed;
  bytes32 internal constant PROXY_RUNTIME_CODE_HASH =
    0xb74d1c69e0eb4cd692ee744b651301e913a866335882f70529b8bc4436165e59;
  bytes32 internal constant OWNED_UPGRADABLE_CREATION_CODE_HASH =
    0x4da757b832b62693a8cff5282cbb4e6a9fb47354948cd68776fdb3aacb0b2dbd;

  function test_Proxy_CreationCodeMatchesHardhatBuild() public view {
    assertEq(keccak256(vm.getCode("Proxy.sol:Proxy")), PROXY_CREATION_CODE_HASH);
  }

  // The same runtime code, metadata included, is deployed as the registry at
  // 0x8E5C7EFC9636A6A0408A46BB7F617094B81e5dba on Ethereum mainnet and OP mainnet.
  function test_Proxy_RuntimeCodeMatchesDeployedRegistry() public view {
    assertEq(keccak256(vm.getDeployedCode("Proxy.sol:Proxy")), PROXY_RUNTIME_CODE_HASH);
  }

  function test_OwnedUpgradable_CreationCodeMatchesHardhatBuild() public pure {
    assertEq(keccak256(type(OwnedUpgradable).creationCode), OWNED_UPGRADABLE_CREATION_CODE_HASH);
  }
}
