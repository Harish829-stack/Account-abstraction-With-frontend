import { ethers } from 'ethers';
import { readModule } from './backendApi';

/**
 * A read-only handle on one of the project's validator modules (social recovery, passkey) with the same call shape as
 * an ethers Contract (`await contract.canRecover(a, b)`), but each call is an allow-listed read made by the backend.
 * The browser never talks to an RPC node.
 */
export function moduleContract(address, abi, chainId) {
  const iface = new ethers.Interface(abi);
  return new Proxy({}, {
    get(_target, name) {
      if (typeof name !== 'string') return undefined;
      let fragment;
      try { fragment = iface.getFunction(name); } catch { return undefined; }
      if (!fragment) return undefined;
      return async (...args) => {
        const data = iface.encodeFunctionData(fragment, args);
        const raw = await readModule({ chainId, to: address, data });
        const decoded = iface.decodeFunctionResult(fragment, raw);
        return fragment.outputs.length === 1 ? decoded[0] : decoded;
      };
    },
  });
}
