// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessError} from "@synthetixio/core-contracts/contracts/errors/AccessError.sol";
import {CannonSubscription} from "../contracts/CannonSubscription.sol";
import {Subscription} from "../contracts/storage/Subscription.sol";
import {RegistryFixture} from "./RegistryFixture.sol";

contract CannonSubscriptionTest is RegistryFixture {
  // --- helpers that rebuild the state a mocha before hook left behind ---

  // before('register default plan') of 'membership management'
  function _registerDefaultPlan() internal {
    vm.prank(OWNER);
    subscription.setAvailablePlans(_plans1(1));
  }

  function _plans1(uint16 a) internal pure returns (uint16[] memory plans) {
    plans = new uint16[](1);
    plans[0] = a;
  }

  // fixtureSigner(): a fresh wallet with 100 ETH
  function _signer(string memory name) internal returns (address who) {
    who = makeAddr(name);
    vm.deal(who, 100 ether);
  }

  function _mintAndApprove(address who, uint256 amount, uint256 allowance) internal {
    vm.startPrank(who);
    token.mint(who, amount);
    token.approve(address(subscription), allowance);
    vm.stopPrank();
  }

  // --- when a plan is not registered ---

  // 'should not have a default plan'
  function test_NoPlan_HasNoDefaultPlan() public view {
    assertEq(subscription.getAvailablePlans(address(0)).length, 0);
  }

  // 'should return PlanNotFound when getting a non-existent plan'
  function test_NoPlan_GetPlanRevertsPlanNotFound() public {
    vm.expectRevert(abi.encodeWithSelector(Subscription.PlanNotFound.selector, 420));
    subscription.getPlan(420);
  }

  // --- when registering a plan ---

  // 'should revert when not owner'
  function test_RegisterPlan_SetAvailablePlansRevertsWhenNotOwner() public {
    address randomUser = _signer("randomUser");
    uint16[] memory plans = new uint16[](3);
    plans[0] = 100;
    plans[1] = 100;
    plans[2] = 100;
    vm.expectRevert(abi.encodeWithSelector(AccessError.Unauthorized.selector, randomUser));
    vm.prank(randomUser);
    subscription.setAvailablePlans(plans);
  }

  // 'register default plan'
  function test_RegisterPlan_RegisterDefaultPlan() public {
    vm.expectEmit(address(subscription));
    emit CannonSubscription.AvailablePlansChanged(_plans1(1));
    vm.prank(OWNER);
    subscription.setAvailablePlans(_plans1(1));

    uint16[] memory plans = subscription.getAvailablePlans(address(0));
    assertEq(plans.length, 1);
    assertEq(plans[0], 1);
  }

  // --- membership management ---

  // 'returns empty membership for user without one'
  function test_Membership_EmptyForUserWithoutOne() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    Subscription.Membership memory membership = subscription.getMembership(randomUser);
    assertEq(membership.planId, 0);
    assertEq(membership.activeFrom, 0);
    assertEq(membership.activeUntil, 0);
    assertEq(membership.availableCredits, 0);
  }

  // 'reverts when purchasing an invalid number of terms'
  function test_Membership_PurchaseRevertsOnInvalidAmountOfTerms() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");

    // signer 0 has no membership and no tokens: the zero check comes first
    vm.expectRevert(abi.encodeWithSelector(CannonSubscription.InvalidAmountOfTerms.selector, 0));
    vm.prank(OWNER);
    subscription.purchaseMembership(1, 0);

    _mintAndApprove(randomUser, 1234123400, 1234123400);
    // paid in full, rejected by the plan's maxTerms (30)
    vm.expectRevert(abi.encodeWithSelector(Subscription.InvalidAmountOfTerms.selector, 12341234));
    vm.prank(randomUser);
    subscription.purchaseMembership(1, 12341234);
  }

  // 'reverts when attempting to gift membership as non owner'
  function test_Membership_GiftRevertsWhenNotOwner() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    vm.expectRevert(abi.encodeWithSelector(AccessError.Unauthorized.selector, randomUser));
    vm.prank(randomUser);
    subscription.giftMembership(randomUser, 1, 2);
  }

  // 'can gift a membership'
  function test_Membership_CanGift() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    uint256 timestamp = block.timestamp;

    vm.expectEmit(address(subscription));
    emit CannonSubscription.MembershipGifted(randomUser, 1, 1);
    vm.prank(OWNER);
    subscription.giftMembership(randomUser, 1, 1);

    Subscription.Membership memory membership = subscription.getMembership(randomUser);
    assertEq(membership.planId, 1);
    assertEq(membership.activeFrom, timestamp);
    assertEq(membership.availableCredits, 10);
    assertEq(membership.activeUntil, timestamp + 86400 * 1);
  }

  // 'can purchase a 1 month membership'
  function test_Membership_CanPurchaseOneMonth() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    uint256 timestamp = block.timestamp;

    _mintAndApprove(randomUser, 100, 100);

    vm.expectEmit(address(subscription));
    emit CannonSubscription.MembershipPurchased(randomUser, 1, 1, 100);
    vm.prank(randomUser);
    subscription.purchaseMembership(1, 1);

    Subscription.Membership memory membership = subscription.getMembership(randomUser);
    assertEq(membership.planId, 1);
    assertEq(membership.activeFrom, timestamp);
    assertEq(membership.availableCredits, 10);
    assertEq(membership.activeUntil, timestamp + 86400 * 1);

    assertEq(token.balanceOf(randomUser), 0);
    // the payment went to the vault
    assertEq(token.balanceOf(OWNER), 100);
  }

  // 'can purchase a 2 month membership, use credits, and roll over'
  function test_Membership_PurchaseTwoMonthsUseCreditsAndRollOver() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    address randomConsumer = _signer("randomConsumer");
    uint256 timestamp = block.timestamp;

    _mintAndApprove(randomUser, 200, 200);

    vm.prank(randomUser);
    subscription.purchaseMembership(1, 2);

    Subscription.Membership memory membership = subscription.getMembership(randomUser);
    assertEq(membership.planId, 1);
    assertEq(membership.activeFrom, timestamp);
    assertEq(membership.availableCredits, 10);
    assertEq(membership.activeUntil, timestamp + 86400 * 2);

    vm.prank(OWNER);
    subscription.allocateCreditConsumer(randomConsumer, 20);

    // now use all of the remaining credits for this period
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 9);

    vm.expectRevert(abi.encodeWithSelector(Subscription.InsufficientCredits.selector, 2, 1));
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 2);

    // now move forward in time
    vm.warp(timestamp + 86450);

    // now use all of the remaining credits
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 10);

    // now cancel the subscription (should not be possible because insufficient terms are remaining)
    vm.expectRevert(abi.encodeWithSelector(CannonSubscription.NoTermToCancel.selector, randomUser));
    vm.prank(randomUser);
    subscription.cancelMembership();
  }

  // 'reverts when purchasing a membership outside of the available ones'
  function test_Membership_PurchaseRevertsWhenPlanNotAvailable() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    vm.expectRevert(abi.encodeWithSelector(CannonSubscription.PlanNotAvailable.selector, randomUser, 2));
    vm.prank(randomUser);
    subscription.purchaseMembership(2, 1);
  }

  // 'reverts when attempting to set custom plans as non owner'
  function test_Membership_SetCustomPlansRevertsWhenNotOwner() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    vm.expectRevert(abi.encodeWithSelector(AccessError.Unauthorized.selector, randomUser));
    vm.prank(randomUser);
    subscription.setCustomPlans(randomUser, _plans1(2));
  }

  // 'reverts when attempting to allocate credits as non owner'
  function test_Membership_AllocateCreditsRevertsWhenNotOwner() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    vm.expectRevert(abi.encodeWithSelector(AccessError.Unauthorized.selector, randomUser));
    vm.prank(randomUser);
    subscription.allocateCreditConsumer(randomUser, 2);
  }

  // 'can purchase a custom membership and use credits, then cancel, then update plan and cant get back in'
  function test_Membership_CustomMembershipUseCreditsThenCancel() public {
    _registerDefaultPlan();
    address randomUser = _signer("randomUser");
    address randomConsumer = _signer("randomConsumer");

    vm.prank(OWNER);
    subscription.setCustomPlans(randomUser, _plans1(2));

    uint256 timestamp = block.timestamp;

    _mintAndApprove(randomUser, 100, 200);

    vm.prank(randomUser);
    subscription.purchaseMembership(2, 2);

    Subscription.Membership memory membership = subscription.getMembership(randomUser);
    assertEq(membership.planId, 2);
    assertEq(membership.activeFrom, timestamp);
    assertEq(membership.availableCredits, 5);
    assertEq(membership.activeUntil, timestamp + 43200 * 2);

    assertEq(token.balanceOf(randomUser), 0);

    // cannot use more credits than is allocated to the credit consumer
    vm.expectRevert(
      abi.encodeWithSelector(CannonSubscription.CreditConsumerExhausted.selector, randomConsumer, 6, 0)
    );
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 6);

    vm.prank(OWNER);
    subscription.allocateCreditConsumer(randomConsumer, 6);

    // cannot use more credits than is in the account
    vm.expectRevert(abi.encodeWithSelector(Subscription.InsufficientCredits.selector, 6, 5));
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 6);

    // now use some of the remaining credits
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 2);

    // now use all of the remaining credits
    vm.prank(randomConsumer);
    subscription.useMembershipCredits(randomUser, 3);

    // hardhat mined a block per transaction, so a few seconds of the first term had passed by the cancel;
    // without them two whole terms are pending and the refund is 100, not 50
    vm.warp(timestamp + 10);

    // now cancel the subscription
    vm.prank(randomUser);
    subscription.cancelMembership();

    // should have gotten refund
    assertEq(token.balanceOf(randomUser), 50);

    Subscription.Membership memory cancelledMembership = subscription.getMembership(randomUser);
    assertEq(cancelledMembership.planId, 0);
    assertEq(cancelledMembership.activeFrom, 0);
    assertEq(cancelledMembership.availableCredits, 0);
    assertEq(cancelledMembership.activeUntil, 0);
  }
}
