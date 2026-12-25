// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title IConfidentialTransferReceiver
/// @notice ERC-7984 transfer-and-call receiver hook (same signature as OpenZeppelin's IERC7984Receiver 0.5.x,
///         used by Zama's cUSDCMock).
interface IConfidentialTransferReceiver {
    /// @notice Called by the token after `amount` has been credited to this contract.
    /// @dev The hook must return an encrypted boolean. Returning false (or an uninitialized value) makes the token
    ///      attempt a refund of `amount` to `from`. The returned `ebool` must be ACL-allowed to this contract and
    ///      transiently allowed to the token contract (`msg.sender`), which uses it to decide on the refund.
    /// @param operator The caller of the token transfer (the token passes its own `msg.sender`).
    /// @param from The sender whose balance was debited.
    /// @param amount The encrypted amount credited to this contract (handle already allowed to this contract).
    /// @param data Arbitrary calldata supplied by the sender.
    function onConfidentialTransferReceived(
        address operator,
        address from,
        euint64 amount,
        bytes calldata data
    ) external returns (ebool);
}
