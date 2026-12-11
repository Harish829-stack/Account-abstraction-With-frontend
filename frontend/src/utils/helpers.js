import { ethers } from 'ethers';
import { sendUserOperation, estimateUserOperationGas, getDynamicGasFees } from './bundler';
import { getFactoryArgs, nonceKeyForValidator, SMART_SESSIONS } from './nexus';
import { getAccountChainState, getEntryPointNonce, getMarketPrices, getPredictedAccountAddress } from './backendApi';
import { computeUserOpHash } from './userOpHash';

/** Factory salt index of the user's account (one Nexus 1.3.3 account per owner). */
export const DEFAULT_ACCOUNT_INDEX = 1n;

/** Counterfactual address of the owner's Nexus 1.3.3 account (official factory). */
export async function predictSmartAccountAddress(eoaAddress, chainId) {
  if (!eoaAddress || !chainId) return null;
  try {
    return await getPredictedAccountAddress({ ownerAddress: eoaAddress, chainId });
  } catch (err) {
    console.error("Failed to predict smart account address:", err);
    return null;
  }
}

export function toHex(value) {
  return "0x" + BigInt(value).toString(16);
}

export async function getEthPriceInUsd(chainId) {
  try {
    if (!chainId) return 3300;
    // The backend keeps the Chainlink price in its database; the browser never reads the feed.
    const prices = await getMarketPrices({ chainId });
    const price = Number(prices?.ETH_USD?.priceUsd);
    return price > 0 ? price : 3300;
  } catch (e) {
    console.warn("Failed to fetch the ETH price from the backend, using fallback 3300:", e);
    return 3300;
  }
}

export function formatNum(value, decimals = 18) {
  if (!value) return "0.0";
  const num = Number(value) / (10 ** decimals);
  return num.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

export function shortenAddress(address) {
  if (!address) return "0x000...0000";
  return address.slice(0, 6) + "..." + address.slice(-4);
}

export function packUserOp(userOp) {
  const accountGasLimits = ethers.concat([
    ethers.zeroPadValue(ethers.toBeHex(userOp.verificationGasLimit || 0), 16),
    ethers.zeroPadValue(ethers.toBeHex(userOp.callGasLimit || 0), 16)
  ]);
  
  const gasFees = ethers.concat([
    ethers.zeroPadValue(ethers.toBeHex(userOp.maxPriorityFeePerGas || 0), 16),
    ethers.zeroPadValue(ethers.toBeHex(userOp.maxFeePerGas || 0), 16)
  ]);

  let paymasterAndData = "0x";
  if (userOp.paymaster && userOp.paymaster !== "0x") {
    const pmVerificationGasLimit = ethers.zeroPadValue(ethers.toBeHex(userOp.paymasterVerificationGasLimit || 0), 16);
    const pmPostOpGasLimit = ethers.zeroPadValue(ethers.toBeHex(userOp.paymasterPostOpGasLimit || 0), 16);
    const pmData = userOp.paymasterData && userOp.paymasterData !== "0x" ? userOp.paymasterData : "0x";
    
    paymasterAndData = ethers.concat([
      userOp.paymaster,
      pmVerificationGasLimit,
      pmPostOpGasLimit,
      pmData
    ]);
  }

  let initCode = "0x";
  if (userOp.factory && userOp.factory !== "0x") {
    initCode = ethers.concat([
      userOp.factory,
      userOp.factoryData || "0x"
    ]);
  }

  return {
    sender: userOp.sender,
    nonce: userOp.nonce || "0x0",
    initCode,
    callData: userOp.callData || "0x",
    accountGasLimits,
    preVerificationGas: userOp.preVerificationGas || "0x0",
    gasFees,
    paymasterAndData,
    signature: userOp.signature || "0x"
  };
}

export function encodeERC7579Single(target, value, callData) {
    const EXEC_MODE_DEFAULT = "0x0000000000000000000000000000000000000000000000000000000000000000";
    const executionCalldata = ethers.concat([
        target,
        ethers.zeroPadValue(ethers.toBeHex(value), 32),
        callData
    ]);
    const nexusIface = new ethers.Interface(["function execute(bytes32 mode, bytes calldata executionCalldata)"]);
    return nexusIface.encodeFunctionData("execute", [EXEC_MODE_DEFAULT, executionCalldata]);
}

export function encodeERC7579Batch(targets, values, callDatas) {
    const EXEC_MODE_BATCH = "0x0100000000000000000000000000000000000000000000000000000000000000";
    const abiCoder = new ethers.AbiCoder();
    const executions = targets.map((target, i) => ({
        target,
        value: values[i],
        callData: callDatas[i]
    }));
    const executionCalldata = abiCoder.encode(
        ["tuple(address target, uint256 value, bytes callData)[]"],
        [executions]
    );
    const nexusIface = new ethers.Interface(["function execute(bytes32 mode, bytes calldata executionCalldata)"]);
    return nexusIface.encodeFunctionData("execute", [EXEC_MODE_BATCH, executionCalldata]);
}

/** initCode parts for deploying the owner's account in its first user op. */
export function getAccountFactoryArgs(eoaAddress) {
    return getFactoryArgs(eoaAddress, DEFAULT_ACCOUNT_INDEX);
}

export function getNonceForValidator(validatorAddress) {
    // Nexus 1.3.3 nonce key layout: [3 bytes batch][1 byte mode][20 bytes validator].
    // The owner validator (K1MeeValidator) is the DEFAULT validator → key 0.
    return nonceKeyForValidator(validatorAddress);
}

export async function buildAndSendAccountOp(
  signer, 
  provider, 
  smartAccountAddress, 
  callData, 
  entryPointAddress, 
  validatorAddress,
  chainId,
  initCodeObj = null
) {
    // `provider` is kept for existing callers. The nonce comes from the backend and the userOp hash is computed
    // locally, so this flow makes no RPC reads from the browser.
    let nonce;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        nonce = await getEntryPointNonce({ smartAccountAddress, chainId, key: getNonceForValidator(validatorAddress) });
        break;
      } catch (e) {
        if (attempt === 2) throw e;
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }

    const { maxPriorityFeePerGas, maxFeePerGas } = await getDynamicGasFees(provider, chainId);

    const rpcUserOp = {
        sender: smartAccountAddress,
        nonce: toHex(nonce),
        factory: initCodeObj ? initCodeObj.factory : "0x",
        factoryData: initCodeObj ? initCodeObj.factoryData : "0x",
        callData,
        callGasLimit: "0x0",
        verificationGasLimit: "0x0",
        preVerificationGas: "0x0",
        maxFeePerGas: toHex(maxFeePerGas),
        maxPriorityFeePerGas: toHex(maxPriorityFeePerGas),
        paymaster: "0x",
        paymasterVerificationGasLimit: "0x",
        paymasterPostOpGasLimit: "0x",
        paymasterData: "0x",
        // This MUST be a mathematically valid ECDSA signature, otherwise ECDSA.recover reverts!
        signature: "0xb4a4a8d05903b41bf3ec2f1fbf2a2753a80db61b8f041498801ceb3252a1baea26e3863a35bce34c1184d0ef620e7f78083c27e8a93e36eab0f2bc0da26427a11c",
    };

    try {
        const est = await estimateUserOperationGas(rpcUserOp, chainId);
        // Add a 10% margin as requested, and enforce minimums to prevent "must be at least 10000" bundler errors
        let callGasWithMargin = (BigInt(est.callGasLimit || 0) * 11n) / 10n;
        let vgfWithMargin = (BigInt(est.verificationGasLimit || 0) * 11n) / 10n;
        let pvgWithMargin = (BigInt(est.preVerificationGas || 0) * 11n) / 10n;

        // Enforce safe minimums
        if (vgfWithMargin < 150000n) vgfWithMargin = 150000n;
        if (callGasWithMargin < 50000n) callGasWithMargin = 50000n;
        if (pvgWithMargin < 50000n) pvgWithMargin = 50000n;

        rpcUserOp.callGasLimit = toHex(callGasWithMargin);
        rpcUserOp.verificationGasLimit = toHex(vgfWithMargin);
        rpcUserOp.preVerificationGas = toHex(pvgWithMargin);
    } catch (estErr) {
        console.error("Gas estimation failed:", estErr.message);
        throw new Error("Gas estimation failed: " + estErr.message);
    }

    const packedOp = packUserOp(rpcUserOp);
    const userOpHash = computeUserOpHash(packedOp, entryPointAddress, chainId);

    const rawSig = await signer.signMessage(ethers.getBytes(userOpHash));
    rpcUserOp.signature = rawSig;

    const opHash = await sendUserOperation(rpcUserOp, chainId);
    return opHash;
}

export async function getPrevValidator(accountAddr, targetValidator, chainId) {
    const SENTINEL = "0x0000000000000000000000000000000000000001";
    try {
        const state = await getAccountChainState({ smartAccountAddress: accountAddr, chainId, force: true });
        if (!state?.modules?.ok) return SENTINEL;
        let prev = SENTINEL;
        for (const v of state.modules.rawValidators) {
            if (v.toLowerCase() === targetValidator.toLowerCase()) return prev;
            prev = v;
        }
        return prev;
    } catch (e) {
        console.warn("Failed to get prev validator, defaulting to SENTINEL", e);
        return SENTINEL;
    }
}

/**
 * Fetches all installed validator modules from the smart account using
 * getValidatorsPaginated (one call per page), then compares the results
 * against known module addresses from the env config.
 *
 * Returns an object: { hasSessionKey, hasSocialRecovery, hasWebAuthn, rawValidators }
 * Store this in AppContext so all views read from it without individual isModuleInstalled() calls.
 */
export async function getInstalledModules(smartAccountAddress, chainId, env, { force = false } = {}) {
    // The backend reads the account's validator list (one batched call, cached for a few seconds).
    const state = await getAccountChainState({ smartAccountAddress, chainId, force });
    if (!state?.modules?.ok) {
        // No code yet (account not deployed) or the read failed: callers keep what they had.
        throw new Error("Installed modules are not available yet");
    }
    const allValidators = state.modules.rawValidators;
    const lower = (addr) => (addr || "").toLowerCase();
    const has = (addr) => Boolean(addr) && allValidators.some(v => lower(v) === lower(addr));
    return {
        // Agents run on the canonical SmartSessions module (Nexus 1.3.3).
        hasSessionKey:     has(SMART_SESSIONS),
        hasSocialRecovery: has(env.SOCIAL_RECOVERY_VALIDATOR),
        hasWebAuthn:       has(env.WEBAUTHN_VALIDATOR),
        rawValidators:     allValidators,
    };
}
