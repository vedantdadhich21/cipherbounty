// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

import {IConfidentialTransferReceiver} from "../interfaces/IConfidentialTransferReceiver.sol";

/// @title MockConfidentialToken
/// @notice LOCAL / TEST ONLY confidential fungible token with encrypted balances.
/// @dev A deliberately small ERC-7984 subset modelled on the behaviour of Zama's `cUSDCMock`
///      (OpenZeppelin confidential-contracts 0.5.x `ERC7984`):
///        - encrypted balances and total supply (`euint64`), 6 decimals;
///        - `mint` (open, so local tests/scripts can fund wallets without a faucet);
///        - `confidentialTransfer` and `confidentialTransferAndCall` (external input + proof, or an already
///          permitted `euint64` handle), including the receiver hook, `ebool` success check and refund path;
///        - the returned `transferred` handle is allowed to both `from` and `to` (so a receiving contract can
///          update its own encrypted accounting from the returned handle), and to the caller transiently.
///
///      It is NOT a production token and is never meant to be deployed to a public network. On BSC testnet the
///      operator deploys {CipherBounty} against the real `cUSDCMock` instead.
contract MockConfidentialToken is ZamaMultiChainConfig {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;

    mapping(address account => euint64) private _balances;
    euint64 private _totalSupply;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 indexed amount);

    error ZeroAddress();
    error UnauthorizedUseOfEncryptedAmount(euint64 amount, address user);
    error InvalidReceiver(address receiver);
    error UnauthorizedReceiverReturn(ebool retval, address receiver);

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
    }

    // -------------------------------------------------------------------------
    // Views
    // -------------------------------------------------------------------------

    function confidentialTotalSupply() external view returns (euint64) {
        return _totalSupply;
    }

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    // -------------------------------------------------------------------------
    // Mint (mock faucet)
    // -------------------------------------------------------------------------

    /// @notice Mints an encrypted amount to `to`. Open on purpose: local test faucet only.
    function mint(address to, externalEuint64 encryptedAmount, bytes calldata inputProof) external returns (euint64) {
        if (to == address(0)) revert ZeroAddress();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        return _mint(to, amount);
    }

    // -------------------------------------------------------------------------
    // Confidential transfers
    // -------------------------------------------------------------------------

    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64) {
        return _transfer(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        _requireAllowed(amount, msg.sender);
        return _transfer(msg.sender, to, amount);
    }

    function confidentialTransferAndCall(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        bytes calldata data
    ) external returns (euint64) {
        return _transferAndCall(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof), data);
    }

    function confidentialTransferAndCall(
        address to,
        euint64 amount,
        bytes calldata data
    ) external returns (euint64) {
        _requireAllowed(amount, msg.sender);
        return _transferAndCall(msg.sender, to, amount, data);
    }

    // -------------------------------------------------------------------------
    // Internals (mirrors OpenZeppelin ERC7984 0.5.x semantics)
    // -------------------------------------------------------------------------

    function _mint(address to, euint64 amount) internal returns (euint64) {
        return _update(address(0), to, amount);
    }

    function _transfer(address from, address to, euint64 amount) internal returns (euint64) {
        if (from == address(0)) revert ZeroAddress();
        if (to == address(0)) revert ZeroAddress();
        return _update(from, to, amount);
    }

    function _requireAllowed(euint64 amount, address user) internal view {
        if (!FHE.isAllowed(amount, user)) revert UnauthorizedUseOfEncryptedAmount(amount, user);
    }

    function _transferAndCall(
        address from,
        address to,
        euint64 amount,
        bytes calldata data
    ) internal returns (euint64 transferred) {
        euint64 sent = _transfer(from, to, amount);

        ebool success;
        if (to.code.length > 0) {
            try IConfidentialTransferReceiver(to).onConfidentialTransferReceived(msg.sender, from, sent, data) returns (
                ebool retval
            ) {
                if (FHE.isInitialized(retval)) {
                    if (!FHE.isAllowed(retval, to)) revert UnauthorizedReceiverReturn(retval, to);
                    success = retval;
                } else {
                    // An uninitialized return value counts as a rejection (OZ ERC7984Utils semantics).
                    success = FHE.asEbool(false);
                }
            } catch (bytes memory reason) {
                if (reason.length == 0) revert InvalidReceiver(to);
                assembly ("memory-safe") {
                    revert(add(32, reason), mload(reason))
                }
            }
        } else {
            success = FHE.asEbool(true);
        }

        // If the receiver rejected the transfer, try to send it back. The sender is never credited twice.
        euint64 refund = _update(to, from, FHE.select(success, FHE.asEuint64(0), sent));
        transferred = FHE.sub(sent, refund);
        FHE.allowThis(transferred);
        FHE.allowTransient(transferred, msg.sender);
    }

    /// @dev Moves up to `amount` from `from` to `to`. When the balance is insufficient the transferred amount
    ///      is zero (no revert, so no plaintext balance oracle). Zero address means mint/burn.
    function _update(address from, address to, euint64 amount) internal returns (euint64 transferred) {
        ebool success;
        euint64 newValue;

        if (from == address(0)) {
            (success, newValue) = _tryIncrease(_totalSupply, amount);
            FHE.allowThis(newValue);
            _totalSupply = newValue;
        } else {
            (success, newValue) = _tryDecrease(_balances[from], amount);
            FHE.allowThis(newValue);
            FHE.allow(newValue, from);
            _balances[from] = newValue;
        }

        transferred = FHE.select(success, amount, FHE.asEuint64(0));
        FHE.allowThis(transferred);

        if (to == address(0)) {
            euint64 burned = FHE.isInitialized(_totalSupply) ? FHE.sub(_totalSupply, transferred) : transferred;
            FHE.allowThis(burned);
            _totalSupply = burned;
        } else {
            euint64 toBalance = _balances[to];
            euint64 credited = FHE.isInitialized(toBalance) ? FHE.add(toBalance, transferred) : transferred;
            FHE.allowThis(credited);
            FHE.allow(credited, to);
            _balances[to] = credited;
        }

        if (from != address(0)) FHE.allow(transferred, from);
        if (to != address(0)) FHE.allow(transferred, to);

        emit ConfidentialTransfer(from, to, transferred);
    }

    /// @dev a + b, keeping `a` unchanged when the addition would overflow uint64.
    function _tryIncrease(euint64 a, euint64 b) internal returns (ebool success, euint64 updated) {
        if (!FHE.isInitialized(a)) {
            return (FHE.asEbool(true), b);
        }
        euint64 sum = FHE.add(a, b);
        success = FHE.ge(sum, a);
        updated = FHE.select(success, sum, a);
    }

    /// @dev a - b, keeping `a` unchanged when b > a (no underflow).
    function _tryDecrease(euint64 a, euint64 b) internal returns (ebool success, euint64 updated) {
        if (!FHE.isInitialized(a)) {
            return (FHE.eq(b, FHE.asEuint64(0)), FHE.asEuint64(0));
        }
        success = FHE.ge(a, b);
        updated = FHE.select(success, FHE.sub(a, b), a);
    }
}
