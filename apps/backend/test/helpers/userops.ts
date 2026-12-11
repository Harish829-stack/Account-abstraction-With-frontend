import { AbiCoder, concat, toBeHex, zeroPadValue } from "ethers";

const coder = AbiCoder.defaultAbiCoder();

/** ERC-7579 execute(bytes32 mode, bytes executionCalldata) builders for tests. */
export function executeSingle(target: string, value: bigint, data: string): string {
  const mode = zeroPadValue("0x00", 32);
  const execution = concat([target, zeroPadValue(toBeHex(value), 32), data]);
  return concat(["0xe9ae5c53", coder.encode(["bytes32", "bytes"], [mode, execution])]);
}

export function executeBatch(calls: Array<[string, bigint, string]>): string {
  const mode = concat(["0x01", zeroPadValue("0x00", 31)]);
  const execution = coder.encode(["tuple(address,uint256,bytes)[]"], [calls]);
  return concat(["0xe9ae5c53", coder.encode(["bytes32", "bytes"], [mode, execution])]);
}

