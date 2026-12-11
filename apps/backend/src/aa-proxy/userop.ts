import { AbiCoder, concat, getAddress, keccak256, zeroPadValue, toBeHex } from "ethers";

/**
 * ERC-4337 v0.7 UserOperation in its JSON-RPC ("unpacked") form, as bundlers and ERC-7677 paymasters exchange it.
 * Everything here is untrusted client input: parse strictly, never pass unknown fields upstream.
 */
export interface UserOperationV07 {
  sender: string;
  nonce: string;
  factory?: string;
  factoryData?: string;
  callData: string;
  callGasLimit: string;
  verificationGasLimit: string;
  preVerificationGas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  paymaster?: string;
  paymasterVerificationGasLimit?: string;
  paymasterPostOpGasLimit?: string;
  paymasterData?: string;
  signature?: string;
}

export class UserOpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserOpValidationError";
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
const BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const KNOWN_FIELDS = new Set([
  "sender", "nonce", "factory", "factoryData", "callData", "callGasLimit", "verificationGasLimit", "preVerificationGas",
  "maxFeePerGas", "maxPriorityFeePerGas", "paymaster", "paymasterVerificationGasLimit", "paymasterPostOpGasLimit",
  "paymasterData", "signature",
  // Some SDKs send EIP-7702 authorization data; we do not support it and reject it below.
  "eip7702Auth"
]);

export interface ParseLimits {
  /** Max bytes of callData (hex chars / 2). */
  maxCallDataBytes: number;
  /** Max bytes of factoryData, paymasterData and signature each. */
  maxAuxBytes: number;
}

export const DEFAULT_LIMITS: ParseLimits = { maxCallDataBytes: 64 * 1024, maxAuxBytes: 16 * 1024 };

function quantity(value: unknown, field: string, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new UserOpValidationError(`${field} is required`);
    return undefined;
  }
  // Leading zeros are tolerated on input (several SDKs send them) but normalised on output.
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new UserOpValidationError(`${field} must be a hex quantity`);
  const normalised = `0x${BigInt(value).toString(16)}`;
  if (!QUANTITY.test(normalised)) throw new UserOpValidationError(`${field} is out of range`);
  return normalised;
}

function bytes(value: unknown, field: string, maxBytes: number, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new UserOpValidationError(`${field} is required`);
    return undefined;
  }
  if (typeof value !== "string" || !BYTES.test(value)) throw new UserOpValidationError(`${field} must be 0x-prefixed hex bytes`);
  if ((value.length - 2) / 2 > maxBytes) throw new UserOpValidationError(`${field} is too large`);
  return value.toLowerCase();
}

function address(value: unknown, field: string, required: boolean): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new UserOpValidationError(`${field} is required`);
    return undefined;
  }
  if (typeof value !== "string" || !ADDRESS.test(value)) throw new UserOpValidationError(`${field} must be an address`);
  return getAddress(value);
}

/**
 * Parses a v0.7 UserOperation. Gas fields may be "0x0" placeholders (gas estimation and ERC-7677 stub calls run
 * before they are known), so they are only required to be present when `requireGas` is set.
 */
export function parseUserOperation(raw: unknown, opts: { requireGas?: boolean; requireSignature?: boolean; limits?: ParseLimits } = {}): UserOperationV07 {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UserOpValidationError("userOperation must be an object");
  const input = raw as Record<string, unknown>;
  if ("initCode" in input || "paymasterAndData" in input) throw new UserOpValidationError("EntryPoint v0.6 fields are not supported");
  for (const key of Object.keys(input)) {
    if (!KNOWN_FIELDS.has(key)) throw new UserOpValidationError(`Unknown userOperation field: ${key.slice(0, 40)}`);
  }
  if (input.eip7702Auth !== undefined && input.eip7702Auth !== null) throw new UserOpValidationError("EIP-7702 authorizations are not supported");
  const limits = opts.limits ?? DEFAULT_LIMITS;
  const gasRequired = opts.requireGas ?? false;

  const op: UserOperationV07 = {
    sender: address(input.sender, "sender", true)!,
    nonce: quantity(input.nonce, "nonce", true)!,
    callData: bytes(input.callData, "callData", limits.maxCallDataBytes, true)!,
    callGasLimit: quantity(input.callGasLimit, "callGasLimit", gasRequired) ?? "0x0",
    verificationGasLimit: quantity(input.verificationGasLimit, "verificationGasLimit", gasRequired) ?? "0x0",
    preVerificationGas: quantity(input.preVerificationGas, "preVerificationGas", gasRequired) ?? "0x0",
    maxFeePerGas: quantity(input.maxFeePerGas, "maxFeePerGas", gasRequired) ?? "0x0",
    maxPriorityFeePerGas: quantity(input.maxPriorityFeePerGas, "maxPriorityFeePerGas", gasRequired) ?? "0x0"
  };

  const factory = address(input.factory, "factory", false);
  const factoryData = bytes(input.factoryData, "factoryData", limits.maxAuxBytes, false);
  if (factory) {
    op.factory = factory;
    op.factoryData = factoryData ?? "0x";
  } else if (factoryData && factoryData !== "0x") {
    throw new UserOpValidationError("factoryData without factory");
  }

  const paymaster = address(input.paymaster, "paymaster", false);
  if (paymaster) {
    op.paymaster = paymaster;
    op.paymasterVerificationGasLimit = quantity(input.paymasterVerificationGasLimit, "paymasterVerificationGasLimit", false) ?? "0x0";
    op.paymasterPostOpGasLimit = quantity(input.paymasterPostOpGasLimit, "paymasterPostOpGasLimit", false) ?? "0x0";
    op.paymasterData = bytes(input.paymasterData, "paymasterData", limits.maxAuxBytes, false) ?? "0x";
  } else if (input.paymasterData && input.paymasterData !== "0x") {
    throw new UserOpValidationError("paymasterData without paymaster");
  }

  const signature = bytes(input.signature, "signature", limits.maxAuxBytes, opts.requireSignature ?? false);
  if (signature !== undefined) op.signature = signature;
  return op;
}

const coder = AbiCoder.defaultAbiCoder();
const u128 = (hex: string | undefined) => zeroPadValue(toBeHex(BigInt(hex || "0x0")), 16);

/** EntryPoint v0.7 PackedUserOperation pieces. */
export function packUserOperation(op: UserOperationV07) {
  const initCode = op.factory ? concat([op.factory, op.factoryData || "0x"]) : "0x";
  const paymasterAndData = op.paymaster
    ? concat([op.paymaster, u128(op.paymasterVerificationGasLimit), u128(op.paymasterPostOpGasLimit), op.paymasterData || "0x"])
    : "0x";
  return {
    sender: op.sender,
    nonce: BigInt(op.nonce),
    initCode,
    callData: op.callData,
    accountGasLimits: concat([u128(op.verificationGasLimit), u128(op.callGasLimit)]),
    preVerificationGas: BigInt(op.preVerificationGas),
    gasFees: concat([u128(op.maxPriorityFeePerGas), u128(op.maxFeePerGas)]),
    paymasterAndData,
    signature: op.signature || "0x"
  };
}

/**
 * userOpHash exactly as EntryPoint v0.7 `getUserOpHash` computes it:
 * keccak256(abi.encode(keccak256(pack(userOp)), entryPoint, chainId)), where pack hashes the dynamic fields.
 */
export function userOperationHashV07(op: UserOperationV07, entryPoint: string, chainId: number | bigint): string {
  const p = packUserOperation(op);
  const inner = keccak256(coder.encode(
    ["address", "uint256", "bytes32", "bytes32", "bytes32", "uint256", "bytes32", "bytes32"],
    [p.sender, p.nonce, keccak256(p.initCode), keccak256(p.callData), p.accountGasLimits, p.preVerificationGas, p.gasFees, keccak256(p.paymasterAndData)]
  ));
  return keccak256(coder.encode(["bytes32", "address", "uint256"], [inner, entryPoint, BigInt(chainId)]));
}

/** Worst-case gas cost the EntryPoint will require for this operation (v0.7 prefund rule). */
export function maxCostWei(op: UserOperationV07): bigint {
  const gas = BigInt(op.callGasLimit) + BigInt(op.verificationGasLimit) + BigInt(op.preVerificationGas)
    + BigInt(op.paymasterVerificationGasLimit || "0x0") + BigInt(op.paymasterPostOpGasLimit || "0x0");
  return gas * BigInt(op.maxFeePerGas);
}

/** True when every gas field that the prefund depends on is set (non-zero). */
export function hasGasLimits(op: UserOperationV07): boolean {
  return [op.callGasLimit, op.verificationGasLimit, op.preVerificationGas, op.maxFeePerGas].every((v) => BigInt(v) > 0n);
}

const EXECUTE_SELECTOR = "0xe9ae5c53"; // execute(bytes32 mode, bytes executionCalldata) — ERC-7579
const CALLTYPE_SINGLE = "0x00";
const CALLTYPE_BATCH = "0x01";

export interface DecodedCall {
  target: string;
  value: bigint;
  selector: string | null;
}

/**
 * Decodes an ERC-7579 `execute` call (single or batch) into its inner calls. Returns null for anything else
 * (delegatecall, executeFromExecutor, module installs, unknown selectors) so a policy can refuse what it cannot read.
 */
export function decodeErc7579Execute(callData: string): DecodedCall[] | null {
  try {
    if (!callData.toLowerCase().startsWith(EXECUTE_SELECTOR)) return null;
    const [mode, execution] = coder.decode(["bytes32", "bytes"], `0x${callData.slice(10)}`) as unknown as [string, string];
    const callType = mode.slice(0, 4);
    const execType = `0x${mode.slice(4, 6)}`;
    if (execType !== "0x00" && execType !== "0x01") return null;
    const selectorOf = (data: string) => (data.length >= 10 ? data.slice(0, 10).toLowerCase() : null);
    if (callType === CALLTYPE_SINGLE) {
      // abi.encodePacked(target, value, callData)
      if (execution.length < 2 + 52 * 2) return null;
      const target = getAddress(`0x${execution.slice(2, 42)}`);
      const value = BigInt(`0x${execution.slice(42, 106)}`);
      return [{ target, value, selector: selectorOf(`0x${execution.slice(106)}`) }];
    }
    if (callType === CALLTYPE_BATCH) {
      const [calls] = coder.decode(["tuple(address,uint256,bytes)[]"], execution) as unknown as [[string, bigint, string][]];
      if (calls.length === 0 || calls.length > 32) return null;
      return calls.map(([target, value, data]) => ({ target: getAddress(target), value: BigInt(value), selector: selectorOf(data) }));
    }
    return null;
  } catch {
    return null;
  }
}
