// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title IConfidentialToken
/// @notice The subset of the ERC-7984 confidential fungible token interface that CipherBounty relies on.
/// @dev Matches the external ABI of Zama's `cUSDCMock` on BSC testnet
///      (0xbD875FBC6048461f703691793049Da082CeF9e78, OpenZeppelin confidential-contracts 0.5.x).
interface IConfidentialToken {
    /// @notice Transfers an amount already permitted to `msg.sender` and returns the amount actually transferred.
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);

    /// @notice Transfers a freshly encrypted amount (with input proof) and returns the amount actually transferred.
    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64 transferred);

    /// @notice Same as the `euint64` overload, but calls {IConfidentialTransferReceiver-onConfidentialTransferReceived}
    ///         on `to` when `to` is a contract.
    function confidentialTransferAndCall(
        address to,
        euint64 amount,
        bytes calldata data
    ) external returns (euint64 transferred);

    /// @notice Same as the `externalEuint64` overload, but calls the receiver hook on `to`.
    function confidentialTransferAndCall(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        bytes calldata data
    ) external returns (euint64 transferred);

    /// @notice The encrypted balance handle of `account`.
    function confidentialBalanceOf(address account) external view returns (euint64);
}
