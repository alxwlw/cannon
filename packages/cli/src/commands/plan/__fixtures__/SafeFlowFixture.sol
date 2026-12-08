// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
contract SafeFlowFixture {
  event SetBySafe(uint256 value);
  event SetByOwner(uint256 value);
  event SetAfter(uint256 value);
  address public owner;
  address public safe;
  uint256 public bySafe;
  uint256 public byOwner;
  uint256 public afterValue;
  constructor(address owner_, address safe_) {
    owner = owner_;
    safe = safe_;
  }
  function setBySafe(uint256 v) external {
    require(msg.sender == safe, "not the safe");
    bySafe = v;
    emit SetBySafe(v);
  }
  function setByOwner(uint256 v) external {
    require(msg.sender == owner, "not the owner");
    byOwner = v;
    emit SetByOwner(v);
  }
  function setAfter(uint256 v) external {
    afterValue = v;
    emit SetAfter(v);
  }
}
