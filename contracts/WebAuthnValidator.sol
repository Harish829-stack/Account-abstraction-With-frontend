// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.27;

import { PackedUserOperation } from "account-abstraction/interfaces/PackedUserOperation.sol";
import { WebAuthn } from "@openzeppelin/contracts/utils/cryptography/WebAuthn.sol";
import { P256 } from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import { ERC7739Validator } from "erc7739Validator/ERC7739Validator.sol";
import { IValidator } from "./interfaces/modules/IValidator.sol";
import { MODULE_TYPE_VALIDATOR } from "./types/Constants.sol";

/**
 * @title WebAuthnValidator (v2)
 * @notice ERC-7579 validator that lets a passkey (P-256 / WebAuthn) own a Nexus 1.3.3 account.
 *
 * Install:   installModule(1, webAuthnValidator, abi.encode(qx, qy))
 * UserOp:    nonce key selects this validator; userOp.signature =
 *            abi.encode(bytes32 r, bytes32 s, uint256 challengeIndex, uint256 typeIndex,
 *                       bytes authenticatorData, string clientDataJSON)
 *            with challenge = userOpHash (raw 32 bytes, base64url in clientDataJSON).
 * ERC-1271:  ERC-7739 nested typed-data / personal-sign wrapping (same as K1MeeValidator), so a
 *            passkey signature is bound to one account and cannot be replayed on another account
 *            that uses the same passkey.
 *
 * Security changes vs v1:
 *  - ERC-1271 goes through ERC-7739 (v1 accepted raw hashes → cross-account replay).
 *  - onInstall rejects points that are not on the P-256 curve.
 *  - Malformed / short signatures return "invalid" instead of reverting.
 *  - User-verification (UV) flag is required (OZ default, kept explicit).
 */
contract WebAuthnValidator is IValidator, ERC7739Validator {
    bytes4 internal constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    bytes4 internal constant ERC1271_INVALID = 0xffffffff;
    /// @dev 6 head words of abi.encode(r, s, challengeIndex, typeIndex, bytes, string) + 2 length words.
    uint256 internal constant MIN_SIG_LENGTH = 256;

    mapping(address => bytes32) public pubKeyX;
    mapping(address => bytes32) public pubKeyY;

    event WebAuthnKeyRegistered(address indexed smartAccount, bytes32 qx, bytes32 qy);
    event WebAuthnKeyRemoved(address indexed smartAccount);

    error InvalidPublicKey();
    error AlreadyInitialized();

    // ─── IModule ──────────────────────────────────────────────────────────────

    function onInstall(bytes calldata data) external override {
        if (pubKeyX[msg.sender] != bytes32(0)) revert AlreadyInitialized();
        (bytes32 qx, bytes32 qy) = abi.decode(data, (bytes32, bytes32));
        if (!P256.isValidPublicKey(qx, qy)) revert InvalidPublicKey();
        pubKeyX[msg.sender] = qx;
        pubKeyY[msg.sender] = qy;
        emit WebAuthnKeyRegistered(msg.sender, qx, qy);
    }

    function onUninstall(bytes calldata) external override {
        delete pubKeyX[msg.sender];
        delete pubKeyY[msg.sender];
        emit WebAuthnKeyRemoved(msg.sender);
    }

    function isModuleType(uint256 moduleTypeId) external pure override returns (bool) {
        return moduleTypeId == MODULE_TYPE_VALIDATOR;
    }

    function isInitialized(address smartAccount) external view override returns (bool) {
        return pubKeyX[smartAccount] != bytes32(0);
    }

    // ─── IValidator ───────────────────────────────────────────────────────────

    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash)
        external
        view
        override
        returns (uint256)
    {
        return _verify(userOp.sender, userOpHash, userOp.signature) ? 0 : 1;
    }

    /// @notice ERC-1271 via ERC-7739 (nested EIP-712 / personal_sign), bound to msg.sender (the account).
    function isValidSignatureWithSender(address sender, bytes32 hash, bytes calldata signature)
        external
        view
        override
        returns (bytes4)
    {
        return _erc1271IsValidSignatureWithSender(sender, hash, _erc1271UnwrapSignature(signature));
    }

    // ─── ERC-7739 hooks ───────────────────────────────────────────────────────

    function _erc1271IsValidSignatureNowCalldata(bytes32 hash, bytes calldata signature)
        internal
        view
        override
        returns (bool)
    {
        return _verify(msg.sender, hash, signature);
    }

    /// @dev Only the account itself is trusted to pass pre-wrapped hashes.
    function _erc1271CallerIsSafe(address sender) internal view override returns (bool) {
        return sender == msg.sender;
    }

    // ─── Internal ─────────────────────────────────────────────────────────────

    function _verify(address smartAccount, bytes32 challenge, bytes calldata sig) internal view returns (bool) {
        bytes32 qx = pubKeyX[smartAccount];
        if (qx == bytes32(0) || sig.length < MIN_SIG_LENGTH) return false;
        (bool ok, WebAuthn.WebAuthnAuth memory auth) = _decode(sig);
        if (!ok) return false;
        return WebAuthn.verify(abi.encodePacked(challenge), auth, qx, pubKeyY[smartAccount], true);
    }

    /// @dev Bounds-checked decode: returns ok=false instead of reverting on malformed offsets.
    function _decode(bytes calldata sig) internal pure returns (bool ok, WebAuthn.WebAuthnAuth memory auth) {
        uint256 adOff = uint256(bytes32(sig[128:160]));
        uint256 cdOff = uint256(bytes32(sig[160:192]));
        if (adOff > sig.length - 32 || cdOff > sig.length - 32) return (false, auth);
        uint256 adLen = uint256(bytes32(sig[adOff:adOff + 32]));
        uint256 cdLen = uint256(bytes32(sig[cdOff:cdOff + 32]));
        if (adLen > sig.length - adOff - 32 || cdLen > sig.length - cdOff - 32) return (false, auth);
        auth.r = bytes32(sig[0:32]);
        auth.s = bytes32(sig[32:64]);
        auth.challengeIndex = uint256(bytes32(sig[64:96]));
        auth.typeIndex = uint256(bytes32(sig[96:128]));
        auth.authenticatorData = sig[adOff + 32:adOff + 32 + adLen];
        auth.clientDataJSON = string(sig[cdOff + 32:cdOff + 32 + cdLen]);
        return (true, auth);
    }
}
