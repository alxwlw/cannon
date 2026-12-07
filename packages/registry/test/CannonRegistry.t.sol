// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessError} from "@synthetixio/core-contracts/contracts/errors/AccessError.sol";
import {CannonRegistry} from "../contracts/CannonRegistry.sol";
import {CannonSubscription} from "../contracts/CannonSubscription.sol";
import {RegistryFixture} from "./RegistryFixture.sol";

contract CannonRegistryTest is RegistryFixture {
  bytes32 internal constant MODULE = "some-module";
  bytes32 internal constant VARIANT = "1337-main";

  function setUp() public override {
    super.setUp();
    // before('register'): the owner registers the package every describe block works on
    vm.prank(OWNER);
    registry.setPackageOwnership(MODULE, OWNER);
  }

  // --- helpers that rebuild the state a mocha before hook or an earlier it left behind ---

  // before('nominate') of setPackageOwnership()
  function _nominateUser2() internal {
    vm.prank(OWNER);
    registry.nominatePackageOwner(MODULE, user2);
  }

  function _publish(address who, bytes32[] memory tags, string memory url, string memory meta) internal {
    vm.prank(who);
    registry.publish(MODULE, VARIANT, tags, url, meta);
  }

  function _tags1(bytes32 a) internal pure returns (bytes32[] memory tags) {
    tags = new bytes32[](1);
    tags[0] = a;
  }

  function _tags2(bytes32 a, bytes32 b) internal pure returns (bytes32[] memory tags) {
    tags = new bytes32[](2);
    tags[0] = a;
    tags[1] = b;
  }

  function _tags3(bytes32 a, bytes32 b, bytes32 c) internal pure returns (bytes32[] memory tags) {
    tags = new bytes32[](3);
    tags[0] = a;
    tags[1] = b;
    tags[2] = c;
  }

  function _addrs(address a) internal pure returns (address[] memory list) {
    list = new address[](1);
    list[0] = a;
  }

  function _noAddrs() internal pure returns (address[] memory) {
    return new address[](0);
  }

  // before('invoke') of 'successful invoke'
  function _setUser2AndUser3AsPublishers() internal {
    vm.prank(OWNER);
    registry.setAdditionalPublishers(MODULE, _addrs(user2), _addrs(user3));
  }

  function test_Fixture_RegistryIsProxied() public view {
    assertEq(registry.owner(), OWNER);
    assertEq(registry.publishFee(), 0);
    assertTrue(address(registry) != address(implementation));
    assertEq(registry.getImplementation(), address(implementation));
  }

  // --- Upgradedability ---

  // "upgrades to a new implementation"
  function test_Upgrade_ToNewImplementation() public {
    vm.startPrank(OWNER);
    // the former hardhat deploy helper took (token, token, sendBridge, recvBridge, chainId)
    CannonSubscription newSubscription = new CannonSubscription(address(token), address(token));
    newSubscription.registerPlan(86400, 10, 1, 30, 100, false);
    newSubscription.registerPlan(43200, 5, 1, 90, 50, true);
    CannonRegistry newImplementation = new CannonRegistry(address(sendBridge), address(recvBridge), 1);
    newImplementation.setSubscriptionAddress(address(newSubscription));

    registry.upgradeTo(address(newImplementation));
    vm.stopPrank();

    assertEq(registry.getImplementation(), address(newImplementation));
    assertTrue(address(newImplementation) != address(implementation));
  }

  // --- validatePackageName() ---

  // "only allows lowercase letters, numbers, and dashes"
  function test_ValidatePackageName_OnlyAllowsLowercaseNumbersAndDashes() public view {
    assertTrue(registry.validatePackageName("some--mo-du9le"));
    assertFalse(registry.validatePackageName("some_-mo-du9le"));

    assertFalse(registry.validatePackageName("some--mo-du9lE"));
    assertFalse(registry.validatePackageName("some$module"));
  }

  // "does not allow dash at beginning or end"
  function test_ValidatePackageName_RejectsDashAtBeginningOrEnd() public view {
    assertFalse(registry.validatePackageName("some--module-"));
    assertFalse(registry.validatePackageName("-some--module"));
  }

  // "enforces minimum length"
  function test_ValidatePackageName_EnforcesMinimumLength() public view {
    bytes memory testName = "abcdefghijk";
    uint256 minLength = registry.MIN_PACKAGE_NAME_LENGTH();
    assertEq(minLength, 3);

    assertTrue(registry.validatePackageName(_prefix(testName, minLength)));
    assertFalse(registry.validatePackageName(_prefix(testName, minLength - 1)));
  }

  // not in mocha: the edges of the character set and the 32nd character
  function test_ValidatePackageName_CharacterSetEdges() public view {
    assertTrue(registry.validatePackageName("az09-az09"));
    assertFalse(registry.validatePackageName("i-dont-contain-a-null-terminatO"));
    assertFalse(registry.validatePackageName("i-dont-contain-a-null-terminat-"));
  }

  function _prefix(bytes memory str, uint256 len) internal pure returns (bytes32 out) {
    bytes memory cut = new bytes(len);
    for (uint256 i = 0; i < len; i++) cut[i] = str[i];
    out = bytes32(cut);
  }

  // "it validates package names of 32 characters directly"
  function test_ValidatePackageName_Accepts32Characters() public view {
    assertTrue(registry.validatePackageName(0x692D646F6E742D636F6E7461696E2D612D6E756C6C2D7465726D696E61746F72));
    assertTrue(registry.validatePackageName("i-dont-contain-a-null-terminator"));
  }

  // --- setPackageOwnership() ---

  // "should not allow invalid name"
  function test_SetPackageOwnership_RejectsInvalidName() public {
    _nominateUser2();
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.InvalidName.selector, bytes32("some-module-")));
    vm.prank(OWNER);
    registry.setPackageOwnership("some-module-", user2);
  }

  // "should fail when not paying any fee on new module"
  function test_SetPackageOwnership_RevertsWithoutFeeOnNewModule() public {
    _nominateUser2();
    vm.startPrank(OWNER);
    registry.setFees(0, 100);
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.FeeRequired.selector, 100));
    registry.setPackageOwnership("new-module", user2);
    vm.stopPrank();
  }

  // "should allow new package to be registered with fee"
  function test_SetPackageOwnership_RegistersNewPackageWithFee() public {
    _nominateUser2();
    vm.prank(OWNER);
    registry.setFees(0, 100);
    vm.deal(user2, 100);

    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageRegistered("new-module", user2);
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageOwnerChanged("new-module", user2);
    vm.recordLogs();
    vm.prank(user2);
    registry.setPackageOwnership{value: 100}("new-module", user2);

    assertEq(vm.getRecordedLogs().length, 2);
    assertEq(registry.getPackageOwner("new-module"), user2);
    assertEq(address(registry).balance, 100);
  }

  // "only nominated owner can accept ownership"
  function test_SetPackageOwnership_OnlyNominatedOwnerCanAccept() public {
    _nominateUser2();
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.Unauthorized.selector));
    vm.prank(user3);
    registry.setPackageOwnership(MODULE, user3);
  }

  // "accepts ownership"
  function test_SetPackageOwnership_AcceptsOwnership() public {
    _nominateUser2();
    // should not require any fee, so we set fee here without sending money to verify that
    vm.prank(OWNER);
    registry.setFees(0, 100);

    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageOwnerChanged(MODULE, user2);
    vm.recordLogs();
    vm.prank(user2);
    registry.setPackageOwnership(MODULE, user2);

    assertEq(vm.getRecordedLogs().length, 1);
    assertEq(registry.getPackageOwner(MODULE), user2);
  }

  // not in mocha: a third party cannot accept the nominated address's ownership on its behalf
  function test_SetPackageOwnership_RevertsWhenCallerIsNotTheNewOwner() public {
    _nominateUser2();
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.Unauthorized.selector));
    vm.prank(user3);
    registry.setPackageOwnership(MODULE, user2);
    assertEq(registry.getPackageOwner(MODULE), OWNER);
  }

  // not in mocha: a new owner does not inherit the previous owner's additional publishers
  function test_SetPackageOwnership_ClearsAdditionalPublishers() public {
    _setUser2AndUser3AsPublishers();
    assertEq(registry.getAdditionalPublishers(MODULE).length, 1);
    _nominateUser2();
    vm.prank(user2);
    registry.setPackageOwnership(MODULE, user2);

    assertEq(registry.getAdditionalPublishers(MODULE).length, 0);
  }

  // "returns new package owner"
  function test_SetPackageOwnership_ReturnsNewPackageOwner() public {
    _nominateUser2();
    assertEq(registry.getPackageOwner(MODULE), OWNER);
    vm.prank(user2);
    registry.setPackageOwnership(MODULE, user2);

    assertEq(registry.getPackageOwner(MODULE), user2);
  }

  // "sends package ownership change function"
  function test_SetPackageOwnership_SendsOwnershipChangeToL2() public {
    _nominateUser2();
    vm.prank(user2);
    registry.setPackageOwnership(MODULE, user2);

    assertEq(
      sendBridge.lastCrossChainMessage(),
      abi.encodePacked(bytes4(0xbc1fe85d), MODULE, abi.encode(user2))
    );
  }

  // not in mocha: registering a package for another address sends that address to L2, not the caller
  function test_SetPackageOwnership_SendsRegisteredOwnerToL2() public {
    vm.prank(OWNER);
    registry.setPackageOwnership("new-module", user2);

    assertEq(sendBridge.lastCrossChainMessage(), abi.encodePacked(bytes4(0xbc1fe85d), bytes32("new-module"), abi.encode(user2)));
  }

  // "only works when the cross domain sender is correct"
  function test_SetPackageOwnership_L2_OnlyWorksWhenCrossDomainSenderIsCorrect() public {
    _nominateUser2();
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.WrongChain.selector, 1));
    recvBridge.doCall(address(registry), abi.encodeCall(CannonRegistry.setPackageOwnership, (MODULE, user2)));
    assertEq(registry.getPackageOwner(MODULE), OWNER);
  }

  // "works"
  function test_SetPackageOwnership_L2_Works() public {
    _nominateUser2();
    recvBridge.setXDomainMessageSender(address(registry));
    recvBridge.doCall(address(registry), abi.encodeCall(CannonRegistry.setPackageOwnership, (MODULE, user2)));

    assertEq(registry.getPackageOwner(MODULE), user2);
    // the nomination is cleared by the ownership change
    assertEq(registry.getPackageNominatedOwner(MODULE), address(0));
  }

  // --- publish() ---

  // "should fail when not paying any fee"
  function test_Publish_RevertsWithoutFee() public {
    vm.startPrank(OWNER);
    registry.setFees(100, 0);
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.FeeRequired.selector, 100));
    registry.publish{value: 0}("some-module-", VARIANT, _tags1("0.0.1"), "", "ipfs://some-module-meta@0.0.1");
    vm.stopPrank();
  }

  // "should fail when paying insufficient amount of fee"
  function test_Publish_RevertsWithInsufficientFee() public {
    vm.deal(OWNER, 1 ether);
    vm.startPrank(OWNER);
    registry.setFees(100, 0);
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.FeeRequired.selector, 100));
    registry.publish{value: 80}("some-module-", VARIANT, _tags1("0.0.1"), "", "ipfs://some-module-meta@0.0.1");
    vm.stopPrank();
  }

  // "should not allow to publish empty url"
  function test_Publish_RevertsOnEmptyUrl() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.InvalidUrl.selector, ""));
    vm.prank(OWNER);
    registry.publish("some-module-", VARIANT, _tags1("0.0.1"), "", "ipfs://some-module-meta@0.0.1");
  }

  // "should validate missing tags"
  function test_Publish_RevertsOnMissingTags() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.InvalidTags.selector));
    vm.prank(OWNER);
    registry.publish(MODULE, VARIANT, new bytes32[](0), "ipfs://some-module-hash@0.0.1", "ipfs://some-module-meta@0.0.1");
  }

  // "should not allow more than 5 tags"
  function test_Publish_RevertsOnMoreThanFiveTags() public {
    bytes32[] memory tags = new bytes32[](6);
    tags[0] = "one";
    tags[1] = "two";
    tags[2] = "three";
    tags[3] = "four";
    tags[4] = "five";
    tags[5] = "six";
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.InvalidTags.selector));
    vm.prank(OWNER);
    registry.publish(MODULE, VARIANT, tags, "ipfs://some-module-hash@0.0.1", "ipfs://some-module-hash@0.0.1");
  }

  // "should be able to publish new version"
  function test_Publish_NewVersion() public {
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackagePublishWithFee(
      MODULE,
      "0.0.2",
      VARIANT,
      "ipfs://some-module-hash@0.0.2",
      "ipfs://some-module-meta@0.0.2",
      OWNER,
      0
    );
    vm.recordLogs();
    _publish(OWNER, _tags1("0.0.2"), "ipfs://some-module-hash@0.0.2", "ipfs://some-module-meta@0.0.2");

    assertEq(vm.getRecordedLogs().length, 1);
    assertEq(registry.getPackageUrl(MODULE, "0.0.2", VARIANT), "ipfs://some-module-hash@0.0.2");
    assertEq(registry.getPackageMeta(MODULE, "0.0.2", VARIANT), "ipfs://some-module-meta@0.0.2");
  }

  // not in mocha: the event carries the fee that was paid
  function test_Publish_EmitsFeePaid() public {
    vm.deal(OWNER, 1 ether);
    vm.startPrank(OWNER);
    registry.setFees(100, 0);
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackagePublishWithFee(
      MODULE,
      "0.0.2",
      VARIANT,
      "ipfs://some-module-hash@0.0.2",
      "ipfs://some-module-meta@0.0.2",
      OWNER,
      100
    );
    registry.publish{value: 100}(
      MODULE,
      VARIANT,
      _tags1("0.0.2"),
      "ipfs://some-module-hash@0.0.2",
      "ipfs://some-module-meta@0.0.2"
    );
    vm.stopPrank();

    assertEq(address(registry).balance, 100);
  }

  // "should be able to update an older version"
  function test_Publish_OlderVersion() public {
    _publish(OWNER, _tags1("0.0.2"), "ipfs://some-module-hash@0.0.2", "ipfs://some-module-meta@0.0.2");

    vm.expectEmit(address(registry));
    emit CannonRegistry.PackagePublishWithFee(
      MODULE,
      "0.0.1",
      VARIANT,
      "ipfs://some-module-hash@0.0.1",
      "ipfs://some-module-meta@0.0.1",
      OWNER,
      0
    );
    vm.recordLogs();
    _publish(OWNER, _tags1("0.0.1"), "ipfs://some-module-hash@0.0.1", "ipfs://some-module-meta@0.0.1");

    assertEq(vm.getRecordedLogs().length, 1);
    assertEq(registry.getPackageUrl(MODULE, "0.0.1", VARIANT), "ipfs://some-module-hash@0.0.1");
  }

  // "pushes tags"
  function test_Publish_PushesTags() public {
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackagePublishWithFee(
      MODULE,
      "0.0.3",
      VARIANT,
      "ipfs://updated-module-hash@0.0.3",
      "ipfs://updated-module-meta@0.0.3",
      OWNER,
      0
    );
    vm.expectEmit(address(registry));
    emit CannonRegistry.TagPublish(MODULE, VARIANT, "latest", "0.0.3");
    vm.expectEmit(address(registry));
    emit CannonRegistry.TagPublish(MODULE, VARIANT, "stable", "0.0.3");
    vm.recordLogs();
    _publish(
      OWNER,
      _tags3("0.0.3", "latest", "stable"),
      "ipfs://updated-module-hash@0.0.3",
      "ipfs://updated-module-meta@0.0.3"
    );

    assertEq(vm.getRecordedLogs().length, 3);
    assertEq(registry.getPackageUrl(MODULE, "latest", VARIANT), "ipfs://updated-module-hash@0.0.3");
    assertEq(registry.getPackageUrl(MODULE, "stable", VARIANT), "ipfs://updated-module-hash@0.0.3");
  }

  // "should not allow to modify package from another owner"
  function test_Publish_RevertsForAnotherOwner() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.Unauthorized.selector));
    _publish(user2, _tags3("0.0.4", "latest", "stable"), "ipfs://some-module-hash@0.0.4", "ipfs://some-module-meta@0.0.4");
  }

  // --- tag immutability and version tracking ---

  // "should not allow republishing a version"
  function test_TagImmutability_RevertsOnRepublishingVersion() public {
    _publish(OWNER, _tags1("1.0.0"), "ipfs://some-module-hash@1.0.0", "ipfs://some-module-meta@1.0.0");

    vm.expectRevert(
      abi.encodeWithSelector(
        CannonRegistry.RepublishNotAllowed.selector,
        MODULE,
        VARIANT,
        bytes32("1.0.0"),
        bytes16("version")
      )
    );
    _publish(OWNER, _tags1("1.0.0"), "ipfs://some-module-hash@1.0.0-new", "ipfs://some-module-meta@1.0.0-new");
  }

  // "should not allow turning a tag into a version"
  function test_TagImmutability_RevertsOnTurningTagIntoVersion() public {
    _publish(OWNER, _tags2("1.2.3.4", "latest"), "ipfs://some-module-hash@latest", "ipfs://some-module-meta@latest");

    vm.expectRevert(
      abi.encodeWithSelector(
        CannonRegistry.RepublishNotAllowed.selector,
        MODULE,
        VARIANT,
        bytes32("latest"),
        bytes16("tag")
      )
    );
    _publish(OWNER, _tags1("latest"), "ipfs://some-module-hash@latest-new", "ipfs://some-module-meta@latest-new");
  }

  // "should correctly track version and tag mutability"
  function test_TagImmutability_TracksVersionAndTagMutability() public {
    _publish(OWNER, _tags2("2.0.0", "stable"), "ipfs://some-module-hash@2.0.0", "ipfs://some-module-meta@2.0.0");

    CannonRegistry.CannonDecodedDeployInfo memory versionInfo = registry.getPackageInfo(MODULE, "2.0.0", VARIANT);
    CannonRegistry.CannonDecodedDeployInfo memory tagInfo = registry.getPackageInfo(MODULE, "stable", VARIANT);

    assertEq(versionInfo.mutability, bytes16("version"));
    assertEq(tagInfo.mutability, bytes16("tag"));
  }

  // "should allow updating a tag to point to a new version"
  function test_TagImmutability_UpdatesTagToNewVersion() public {
    _publish(OWNER, _tags2("3.0.0", "latest"), "ipfs://some-module-hash@3.0.0", "ipfs://some-module-meta@3.0.0");
    assertEq(registry.getPackageInfo(MODULE, "latest", VARIANT).deployUrl, "ipfs://some-module-hash@3.0.0");

    _publish(OWNER, _tags2("4.0.0", "latest"), "ipfs://some-module-hash@4.0.0", "ipfs://some-module-meta@4.0.0");

    assertEq(registry.getPackageInfo(MODULE, "latest", VARIANT).deployUrl, "ipfs://some-module-hash@4.0.0");
  }

  // --- unpublish() ---

  // "should be able to unpublish"
  function test_Unpublish_Unpublishes() public {
    _publish(OWNER, _tags1("0.0.2"), "ipfs://some-module-hash@0.0.2", "ipfs://some-module-meta@0.0.2");
    assertEq(registry.getPackageUrl(MODULE, "0.0.2", VARIANT), "ipfs://some-module-hash@0.0.2");

    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageUnpublish(MODULE, "0.0.2", VARIANT, OWNER);
    vm.recordLogs();
    vm.prank(OWNER);
    registry.unpublish(MODULE, VARIANT, _tags1("0.0.2"));

    assertEq(vm.getRecordedLogs().length, 1);
    assertEq(registry.getPackageUrl(MODULE, "0.0.2", VARIANT), "");
    assertEq(registry.getPackageMeta(MODULE, "0.0.2", VARIANT), "");
  }

  // "should not allow to modify package from another owner"
  function test_Unpublish_RevertsForAnotherOwner() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.Unauthorized.selector));
    vm.prank(user2);
    registry.unpublish(MODULE, VARIANT, _tags3("0.0.4", "latest", "stable"));
  }

  // --- setAdditionalPublishers() ---

  // "only works for owner"
  function test_SetAdditionalPublishers_OnlyWorksForOwner() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.Unauthorized.selector));
    vm.prank(user2);
    registry.setAdditionalPublishers(MODULE, _noAddrs(), _noAddrs());
  }

  // "should emit PackagePublisherChanged event"
  function test_SetAdditionalPublishers_EmitsPackagePublishersChanged() public {
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackagePublishersChanged(MODULE, _addrs(user2));
    vm.recordLogs();
    _setUser2AndUser3AsPublishers();

    assertEq(vm.getRecordedLogs().length, 1);
  }

  // "returns the current list of deployers"
  function test_SetAdditionalPublishers_ReturnsCurrentListOfPublishers() public {
    _setUser2AndUser3AsPublishers();

    assertEq(registry.getAdditionalPublishers(MODULE), _addrs(user2));
  }

  // "grants permission to publish to the user"
  function test_SetAdditionalPublishers_GrantsPermissionToPublish() public {
    _setUser2AndUser3AsPublishers();

    _publish(
      user2,
      _tags3("0.0.10", "latest", "stable"),
      "ipfs://some-module-hash@0.0.10",
      "ipfs://some-module-meta@0.0.10"
    );

    assertEq(registry.getPackageUrl(MODULE, "0.0.10", VARIANT), "ipfs://some-module-hash@0.0.10");
  }

  // "sends cross chain message"
  function test_SetAdditionalPublishers_SendsCrossChainMessage() public {
    _setUser2AndUser3AsPublishers();

    assertEq(
      sendBridge.lastCrossChainMessage(),
      abi.encodeCall(CannonRegistry.setAdditionalPublishers, (MODULE, _noAddrs(), _addrs(user3)))
    );
  }

  // "returns the current list of deployers" (describe 'remove')
  function test_SetAdditionalPublishers_Remove_ReturnsEmptyListOfPublishers() public {
    _setUser2AndUser3AsPublishers();
    assertEq(registry.getAdditionalPublishers(MODULE).length, 1);

    vm.prank(OWNER);
    registry.setAdditionalPublishers(MODULE, _noAddrs(), _noAddrs());

    assertEq(registry.getAdditionalPublishers(MODULE).length, 0);
  }

  // "nominates" (describe 'setAdditionalPublishers()')
  function test_SetAdditionalPublishers_Nominates() public {
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageOwnerNominated(MODULE, OWNER, user2);
    vm.recordLogs();
    vm.prank(OWNER);
    registry.nominatePackageOwner(MODULE, user2);

    assertEq(vm.getRecordedLogs().length, 1);
    assertEq(registry.getPackageNominatedOwner(MODULE), user2);
  }

  // "only works when the cross domain sender is correct" (describe 'setAdditionalPublishers()' > 'l2')
  function test_SetAdditionalPublishers_L2_OnlyWorksWhenCrossDomainSenderIsCorrect() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.WrongChain.selector, 1));
    recvBridge.doCall(
      address(registry),
      abi.encodeCall(CannonRegistry.setAdditionalPublishers, (MODULE, _addrs(user3), _noAddrs()))
    );
  }

  // "works" (describe 'setAdditionalPublishers()' > 'l2')
  function test_SetAdditionalPublishers_L2_Works() public {
    assertEq(registry.getAdditionalPublishers(MODULE).length, 0);
    recvBridge.setXDomainMessageSender(address(registry));
    recvBridge.doCall(
      address(registry),
      abi.encodeCall(CannonRegistry.setAdditionalPublishers, (MODULE, _addrs(user3), _noAddrs()))
    );

    assertEq(registry.getAdditionalPublishers(MODULE), _addrs(user3));
  }

  // --- nominatePackageOwner() ---

  // "should not allow nomination from non-owner"
  function test_NominatePackageOwner_RevertsForNonOwner() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.Unauthorized.selector));
    vm.prank(user2);
    registry.nominatePackageOwner(MODULE, user2);
  }

  // "nominates" (describe 'nominatePackageOwner()')
  function test_NominatePackageOwner_Nominates() public {
    vm.prank(OWNER);
    registry.nominatePackageOwner(MODULE, user2);

    assertEq(registry.getPackageNominatedOwner(MODULE), user2);
  }

  // --- package verification ---

  // "does not allow to verify unexistant packages"
  function test_Verification_RevertsVerifyingUnexistantPackage() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.PackageNotFound.selector));
    registry.verifyPackage("invalid-package");
  }

  // "does not allow to unverify unexistant packages"
  function test_Verification_RevertsUnverifyingUnexistantPackage() public {
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.PackageNotFound.selector));
    registry.unverifyPackage("invalid-package");
  }

  // "emits a verification event"
  function test_Verification_EmitsVerificationEvent() public {
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageVerify(MODULE, user2);
    vm.recordLogs();
    vm.prank(user2);
    registry.verifyPackage(MODULE);

    assertEq(vm.getRecordedLogs().length, 1);
  }

  // "emits an unverification event"
  function test_Verification_EmitsUnverificationEvent() public {
    vm.expectEmit(address(registry));
    emit CannonRegistry.PackageUnverify(MODULE, user2);
    vm.recordLogs();
    vm.prank(user2);
    registry.unverifyPackage(MODULE);

    assertEq(vm.getRecordedLogs().length, 1);
  }

  // --- withdraw() ---

  // "reverts when trying to withdraw not being the owner"
  function test_Withdraw_RevertsForNonOwner() public {
    vm.expectRevert(abi.encodeWithSelector(AccessError.Unauthorized.selector, user2));
    vm.prank(user2);
    registry.withdraw();
  }

  // "reverts if there is no ETH in the contract to withdraw"
  function test_Withdraw_RevertsWithoutEth() public {
    assertEq(address(registry).balance, 0);
    vm.expectRevert(abi.encodeWithSelector(CannonRegistry.WithdrawFail.selector, 0));
    vm.prank(OWNER);
    registry.withdraw();
  }

  // "is able to withdraw the balance"
  function test_Withdraw_WithdrawsBalance() public {
    vm.deal(address(registry), 2 ether);
    uint256 ownerBalance = OWNER.balance;

    vm.prank(OWNER);
    registry.withdraw();

    assertEq(address(registry).balance, 0);
    assertEq(OWNER.balance, ownerBalance + 2 ether);
  }
}
