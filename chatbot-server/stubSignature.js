// Gas-estimation stub signatures, chosen by the validator the user op is routed to.
//
// Nexus 1.3.3 packs the validator into the nonce key:
//   [3 bytes batch id][1 byte validation mode][20 bytes validator][8 bytes sequence]
// A validator of address(0) means the account's default validator (K1MeeValidator, ECDSA).
//
// SmartSessions (ERC-7579, 0x00000000008bDABA73cD9815d79069c247Eb4bDA) reads byte 0 of the
// signature as its mode (0x00 USE, 0x01 ENABLE, 0x02 UNSAFE_ENABLE). The old 65-byte ECDSA stub
// starts with 0xff, so validation reverts (AA23) and estimation fails outright.

const SMART_SESSIONS_ADDRESS = "0x00000000008bDABA73cD9815d79069c247Eb4bDA";

// 65-byte ECDSA-shaped stub (valid s/v range, recovers to a random address).
const ECDSA_STUB_SIGNATURE =
  "0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c";

const SMART_SESSION_MODE_USE = "00";

function getValidatorFromNonce(nonce) {
  const hex = BigInt(nonce ?? 0).toString(16).padStart(64, "0");
  return "0x" + hex.slice(8, 48);
}

function isSmartSessionsOp(userOp) {
  return getValidatorFromNonce(userOp.nonce).toLowerCase() === SMART_SESSIONS_ADDRESS.toLowerCase();
}

/**
 * Stub signature for eth_estimateUserOperationGas.
 * @param {object} userOp
 * @param {object} [opts]
 * @param {string} [opts.stubSignature] use this as-is (required for SmartSessions ENABLE ops:
 *   pass the real enable payload with a mock session-key signature so its length matches)
 * @param {string} [opts.permissionId]  bytes32 of an already-enabled session (SmartSessions USE ops)
 */
function getStubSignature(userOp, opts = {}) {
  if (opts.stubSignature) return opts.stubSignature;
  if (isSmartSessionsOp(userOp)) {
    const id = opts.permissionId;
    if (!id || !/^0x[0-9a-fA-F]{64}$/.test(id)) {
      throw new Error(
        "SmartSessions user op: pass opts.permissionId (USE) or opts.stubSignature (ENABLE) to estimate gas"
      );
    }
    return "0x" + SMART_SESSION_MODE_USE + id.slice(2) + ECDSA_STUB_SIGNATURE.slice(2);
  }
  return ECDSA_STUB_SIGNATURE;
}

module.exports = {
  SMART_SESSIONS_ADDRESS,
  ECDSA_STUB_SIGNATURE,
  getValidatorFromNonce,
  isSmartSessionsOp,
  getStubSignature,
};
