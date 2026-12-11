import { ethers } from 'ethers';

const coder = ethers.AbiCoder.defaultAbiCoder();

/**
 * userOpHash exactly as EntryPoint v0.7 `getUserOpHash` computes it, without asking a node:
 * keccak256(abi.encode(keccak256(abi.encode(sender, nonce, keccak256(initCode), keccak256(callData), accountGasLimits,
 * preVerificationGas, gasFees, keccak256(paymasterAndData))), entryPoint, chainId)).
 * `op` is the packed shape (packUserOp / the passkey flow's op): initCode, callData, accountGasLimits, gasFees,
 * paymasterAndData as hex. Cross-checked against the backend's implementation in userOpHash.test.js.
 */
export function computeUserOpHash(op, entryPoint, chainId) {
  const inner = ethers.keccak256(coder.encode(
    ['address', 'uint256', 'bytes32', 'bytes32', 'bytes32', 'uint256', 'bytes32', 'bytes32'],
    [
      op.sender,
      BigInt(op.nonce),
      ethers.keccak256(op.initCode || '0x'),
      ethers.keccak256(op.callData || '0x'),
      op.accountGasLimits,
      BigInt(op.preVerificationGas || 0),
      op.gasFees,
      ethers.keccak256(op.paymasterAndData || '0x'),
    ],
  ));
  return ethers.keccak256(coder.encode(['bytes32', 'address', 'uint256'], [inner, entryPoint, BigInt(chainId)]));
}
