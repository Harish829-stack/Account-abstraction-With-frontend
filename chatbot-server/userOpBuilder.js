const { ethers } = require('ethers');
const axios = require('axios');
const { getStubSignature } = require('./stubSignature');
// Nexus 1.3.3 uses the canonical EntryPoint v0.7 on every chain.
const ENTRY_POINT_V07 = '0x0000000071727De22E5E9d8BAf0edAc6f37da032';

function toHex(value) {
  return "0x" + BigInt(value).toString(16);
}

function packUserOp(userOp) {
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

function encodeERC7579Single(target, value, callData) {
    const EXEC_MODE_DEFAULT = "0x0000000000000000000000000000000000000000000000000000000000000000";
    const executionCalldata = ethers.concat([
        target,
        ethers.zeroPadValue(ethers.toBeHex(value), 32),
        callData
    ]);
    const nexusIface = new ethers.Interface(["function execute(bytes32 mode, bytes calldata executionCalldata)"]);
    return nexusIface.encodeFunctionData("execute", [EXEC_MODE_DEFAULT, executionCalldata]);
}

function encodeERC7579Batch(targets, values, callDatas) {
    if (!Array.isArray(targets) || !Array.isArray(values) || !Array.isArray(callDatas)) {
        throw new Error("Batch execution inputs must be arrays");
    }
    if (targets.length === 0 || targets.length !== values.length || targets.length !== callDatas.length) {
        throw new Error("Batch execution arrays must be non-empty and the same length");
    }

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


function encodeUniswapSwap(tokenIn, tokenOut, fee, recipient, amountIn, amountOutMinimum, sqrtPriceLimitX96) {
    // We are interacting with MockUniswapRouter which implements swapExactETHForTokens instead of exactInputSingle
    const swapRouterIface = new ethers.Interface([
        "function swapExactETHForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external payable returns (uint256[] memory amounts)"
    ]);
    
    const path = [tokenIn, tokenOut];
    const deadline = Math.floor(Date.now() / 1000) + 3600;
    
    return swapRouterIface.encodeFunctionData("swapExactETHForTokens", [
        amountOutMinimum,
        path,
        recipient,
        deadline
    ]);
}

function encodeERC20Transfer(recipient, amount) {
    const erc20Iface = new ethers.Interface([
        "function transfer(address to, uint256 amount) returns (bool)"
    ]);
    return erc20Iface.encodeFunctionData("transfer", [recipient, amount]);
}

async function getDynamicGasFees(provider, bundlerUrl) {
  let maxPriorityFeePerGas = 1500000000n;
  let maxFeePerGas = 5000000000n;
  
  try {
    const feeData = await provider.getFeeData();
    const chainPriority = feeData.maxPriorityFeePerGas || 1500000000n;
    const chainMaxFee = feeData.maxFeePerGas || (feeData.gasPrice ? feeData.gasPrice * 2n : 5000000000n);
    
    // Mitigate gas price errors by strictly taking on-chain prices + 100 percent margin (2x)
    maxPriorityFeePerGas = chainPriority * 2n;
    maxFeePerGas = chainMaxFee * 2n;
    
  } catch (e) {
    console.warn("Dynamic gas fetch failed completely, using fallbacks");
  }

  // The chain RPC can report a price far below what the bundler accepts (testnets especially).
  // Pimlico bundlers publish their minimum via pimlico_getUserOperationGasPrice; never go below it.
  if (bundlerUrl) {
    try {
      const { data } = await axios.post(bundlerUrl, { jsonrpc: '2.0', id: 1, method: 'pimlico_getUserOperationGasPrice', params: [] }, { timeout: 5000 });
      const fast = data?.result?.fast;
      if (fast?.maxFeePerGas) {
        const bundlerMax = BigInt(fast.maxFeePerGas);
        const bundlerPriority = BigInt(fast.maxPriorityFeePerGas || 0);
        if (bundlerMax > maxFeePerGas) maxFeePerGas = bundlerMax;
        if (bundlerPriority > maxPriorityFeePerGas) maxPriorityFeePerGas = bundlerPriority;
        if (maxPriorityFeePerGas > maxFeePerGas) maxFeePerGas = maxPriorityFeePerGas;
      }
    } catch {
      // Not a Pimlico bundler, or unreachable: keep the chain-derived values.
    }
  }

  return { maxPriorityFeePerGas, maxFeePerGas };
}

// opts: { permissionId } for SmartSessions USE ops, { stubSignature } for ENABLE ops (see stubSignature.js)
async function estimateUserOperationGas(userOp, bundlerUrl, opts = {}) {
  let rpcUrl = bundlerUrl || process.env.BUNDLER_URL;
  const entryPoint = ENTRY_POINT_V07;

  const opToEstimate = { ...userOp };

  if (!opToEstimate.signature || opToEstimate.signature === "0x") {
    opToEstimate.signature = getStubSignature(opToEstimate, opts);
  }

  if (!opToEstimate.factory || opToEstimate.factory === "0x") {
    delete opToEstimate.factory;
    delete opToEstimate.factoryData;
  }
  if (!opToEstimate.paymaster || opToEstimate.paymaster === "0x") {
    delete opToEstimate.paymaster;
    delete opToEstimate.paymasterVerificationGasLimit;
    delete opToEstimate.paymasterPostOpGasLimit;
    delete opToEstimate.paymasterData;
  }

  try {
    const payload = {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_estimateUserOperationGas",
        params: [opToEstimate, entryPoint]
      };
    
    const res = await axios.post(rpcUrl, payload, { headers: { "Content-Type": "application/json" }, timeout: 20000, maxRedirects: 0 });
    const data = res.data;
    
    if (data.error) {
      throw new Error(data.error.message || JSON.stringify(data.error));
    }
    
    const est = data.result;
    // Removed internal buffers here; we apply them contextually in buildAndSendAgentOp
    return est;
  } catch (error) {
    if (error.response && error.response.data && error.response.data.error) {
      throw new Error(error.response.data.error.message);
    }
    throw error;
  }
}

async function sendUserOperation(userOp, bundlerUrl) {
  let rpcUrl = bundlerUrl || process.env.BUNDLER_URL;
  const entryPoint = ENTRY_POINT_V07;

  try {
    const opToSend = { ...userOp };
    
    if (!opToSend.factory || opToSend.factory === "0x") {
      delete opToSend.factory;
      delete opToSend.factoryData;
    }
    if (!opToSend.paymaster || opToSend.paymaster === "0x") {
      delete opToSend.paymaster;
      delete opToSend.paymasterVerificationGasLimit;
      delete opToSend.paymasterPostOpGasLimit;
      delete opToSend.paymasterData;
    }

    const res = await axios.post(
      rpcUrl,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "eth_sendUserOperation",
        params: [opToSend, entryPoint]
      },
      { headers: { "Content-Type": "application/json" }, timeout: 30000, maxRedirects: 0 }
    );

    const data = res.data;
    if (data.error) {
      throw new Error(data.error.message || JSON.stringify(data.error));
    }
    console.log(`[Bundler] accepted UserOp ${data.result} (maxFeePerGas=${opToSend.maxFeePerGas}, priority=${opToSend.maxPriorityFeePerGas}, paymaster=${opToSend.paymaster || 'none'})`);
    return data.result; 
  } catch (error) {
    if (error.response && error.response.data && error.response.data.error) {
      throw new Error(error.response.data.error.message);
    }
    throw error;
  }
}

// Signed ops we sent, kept briefly so a rejected op can be replayed against the EntryPoint to learn why.
const sentOps = new Map();
function rememberSentOp(opHash, packedOp, entryPointAddress, provider, rpcUserOp, bundlerUrl) {
  sentOps.set(String(opHash).toLowerCase(), { packedOp, entryPointAddress, provider, rpcUserOp, bundlerUrl });
  while (sentOps.size > 20) sentOps.delete(sentOps.keys().next().value);
}

// Replays the op as EntryPoint.handleOps via eth_call. Validation failures surface as FailedOp(opIndex, "AAxx ...").
async function dryRunSentOp(opHash) {
  const rec = sentOps.get(String(opHash).toLowerCase());
  if (!rec) return 'no stored op to replay';
  const iface = new ethers.Interface([
    'function handleOps((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature)[] ops,address beneficiary)',
    'error FailedOp(uint256 opIndex,string reason)',
    'error FailedOpWithRevert(uint256 opIndex,string reason,bytes inner)'
  ]);
  try {
    // Beneficiary must be a plain address: a contract that rejects ETH would make the dry run fail for its own reason.
    const data = iface.encodeFunctionData('handleOps', [[rec.packedOp], '0x000000000000000000000000000000000000dEaD']);
    await rec.provider.call({ to: rec.entryPointAddress, data, from: '0x000000000000000000000000000000000000dEaD' });
    return 'handleOps dry run succeeded (the op is valid right now)';
  } catch (e) {
    const raw = e?.data || e?.info?.error?.data || e?.error?.data || e?.revert?.data;
    try {
      const parsed = raw ? iface.parseError(raw) : null;
      if (parsed) {
        const base = `${parsed.name}: ${parsed.args[1]}${parsed.args[2] ? ` inner=${parsed.args[2]}` : ''}`;
        return /AA3\d/.test(String(parsed.args[1])) ? `${base} | paymaster probe: ${await paymasterValidationProbe(rec)}` : base;
      }
    } catch {}
    return `dry run reverted without a decodable reason (inconclusive): ${String(e?.shortMessage || e?.message || e).slice(0, 200)}`;
  }
}

// Replays only the paymaster's validation, called as the EntryPoint (the only caller it accepts). This names the
// real cause of an AA33: an allowance or balance that is too small, a revert reason, or running out of gas.
async function paymasterValidationProbe(rec) {
  try {
    const op = rec.packedOp;
    const pmd = ethers.getBytes(op.paymasterAndData || '0x');
    if (pmd.length < 72) return 'op has no paymaster data';
    const paymaster = ethers.getAddress(ethers.hexlify(pmd.slice(0, 20)));
    const pmVerGas = BigInt(ethers.hexlify(pmd.slice(20, 36)));
    const pmPostGas = BigInt(ethers.hexlify(pmd.slice(36, 52)));
    const token = ethers.getAddress(ethers.hexlify(pmd.slice(52, 72)));
    const agl = ethers.getBytes(op.accountGasLimits), gf = ethers.getBytes(op.gasFees);
    const verGas = BigInt(ethers.hexlify(agl.slice(0, 16))), callGas = BigInt(ethers.hexlify(agl.slice(16, 32)));
    const maxFee = BigInt(ethers.hexlify(gf.slice(16, 32)));
    const maxCost = (verGas + callGas + pmVerGas + pmPostGas + BigInt(op.preVerificationGas)) * maxFee;
    const pmIface = new ethers.Interface([
      'function validatePaymasterUserOp((address sender,uint256 nonce,bytes initCode,bytes callData,bytes32 accountGasLimits,uint256 preVerificationGas,bytes32 gasFees,bytes paymasterAndData,bytes signature) userOp,bytes32 userOpHash,uint256 maxCost) returns (bytes context,uint256 validationData)'
    ]);
    const data = pmIface.encodeFunctionData('validatePaymasterUserOp', [op, ethers.ZeroHash, maxCost]);
    const erc20 = new ethers.Contract(token, ['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)'], rec.provider);
    const [bal, allow, code] = await Promise.all([
      erc20.balanceOf(op.sender).catch(() => null), erc20.allowance(op.sender, paymaster).catch(() => null), rec.provider.getCode(token).catch(() => null)
    ]);
    const out = [`maxCost=${maxCost} wei`, `pmVerificationGasLimit=${pmVerGas}`, `token=${token} hasCode=${code && code !== '0x'}`, `tokenBalance=${bal} allowance=${allow}`];
    try {
      await rec.provider.call({ to: paymaster, from: rec.entryPointAddress, data });
      out.push('validatePaymasterUserOp: ok');
    } catch (e) {
      const raw = e?.data || e?.info?.error?.data || e?.error?.data || e?.revert?.data;
      out.push(`validatePaymasterUserOp reverted: ${e?.revert?.args?.[0] || (raw && raw !== '0x' ? raw : 'empty revert data')} (${String(e?.shortMessage || e?.message || e).slice(0, 160)})`);
    }
    try {
      const used = await rec.provider.estimateGas({ to: paymaster, from: rec.entryPointAddress, data });
      out.push(`validation gas used ~${used} of ${pmVerGas} allowed`);
    } catch (e) { out.push('validation gas estimate failed'); }
    return out.join(' | ');
  } catch (e) {
    return `paymaster probe failed: ${String(e?.message || e).slice(0, 200)}`;
  }
}

// Asks the bundler to validate the exact signed op again (real signature, final gas limits) and reports its current
// minimum gas price next to the fees we sent. Pimlico's own words are the most reliable reason for a rejection.
async function bundlerSecondOpinion(opHash) {
  const rec = sentOps.get(String(opHash).toLowerCase());
  if (!rec?.rpcUserOp || !rec.bundlerUrl) return 'no stored op';
  const out = [];
  try {
    await estimateUserOperationGas(rec.rpcUserOp, rec.bundlerUrl);
    out.push('bundler re-validation: ok');
  } catch (e) {
    out.push(`bundler re-validation: ${String(e?.message || e).slice(0, 400)}`);
  }
  try {
    const { data } = await axios.post(rec.bundlerUrl, { jsonrpc: '2.0', id: 1, method: 'pimlico_getUserOperationGasPrice', params: [] }, { timeout: 5000 });
    const f = data?.result;
    if (f) out.push(`bundler gas price now: slow=${f.slow?.maxFeePerGas} standard=${f.standard?.maxFeePerGas} fast=${f.fast?.maxFeePerGas} (we sent maxFee=${rec.rpcUserOp.maxFeePerGas} priority=${rec.rpcUserOp.maxPriorityFeePerGas})`);
  } catch {}
  try {
    const fee = await rec.provider.getFeeData();
    out.push(`chain now: gasPrice=${fee.gasPrice} maxFee=${fee.maxFeePerGas} priority=${fee.maxPriorityFeePerGas}`);
  } catch {}
  return out.join(' | ');
}

// What does the bundler say about an op it no longer reports a receipt for? Pimlico exposes a status call
// (not_found / not_submitted / submitted / rejected / reverted / included / failed); other bundlers only know getUserOperationByHash.
async function describeUserOpFate(opHash, rpcUrl) {
  const call = async (method) => {
    try {
      const res = await axios.post(rpcUrl, { jsonrpc: "2.0", id: 1, method, params: [opHash] },
        { headers: { "Content-Type": "application/json" }, timeout: 10000, maxRedirects: 0 });
      return res.data?.error ? { error: res.data.error.message || JSON.stringify(res.data.error) } : { result: res.data?.result };
    } catch (e) {
      return { error: String(e?.response?.data?.error?.message || e?.message || e) };
    }
  };
  const status = await call("pimlico_getUserOperationStatus");
  const byHash = await call("eth_getUserOperationByHash");
  return {
    status: status.result?.status || null,
    transactionHash: status.result?.transactionHash || null,
    known: byHash.result != null,
    detail: status.error ? `status: ${status.error}` : ''
  };
}

async function waitForUserOp(opHash, timeoutMs = 90000, bundlerUrl = null) {
  const rpcUrl = bundlerUrl || process.env.BUNDLER_URL;
  const startTime = Date.now();
  let polls = 0;
  
  while (Date.now() - startTime < timeoutMs) {
    try {
      const res = await axios.post(
        rpcUrl,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "eth_getUserOperationReceipt",
          params: [opHash]
        },
        { headers: { "Content-Type": "application/json" }, timeout: 10000, maxRedirects: 0 }
      );
      
      if (res.data && res.data.result) {
        return res.data.result;
      }
    } catch (e) {
      // Ignore network errors during polling
    }

    // Every ~20s ask the bundler whether it still has the op, so a rejected op fails fast with a reason.
    if (++polls % 10 === 0) {
      const fate = await describeUserOpFate(opHash, rpcUrl);
      if (fate.status === "rejected" || fate.status === "failed" || fate.status === "reverted") {
        fate.dryRun = await dryRunSentOp(opHash);
        fate.secondOpinion = await bundlerSecondOpinion(opHash);
        console.error(`[Bundler] UserOp ${opHash} ${fate.status}. EntryPoint dry run: ${fate.dryRun}`);
        console.error(`[Bundler] second opinion: ${fate.secondOpinion}`);
        const err = new Error(`UserOp ${opHash} was ${fate.status} by the bundler`);
        err.code = 'USEROP_REJECTED';
        err.opHash = opHash;
        err.fate = fate;
        throw err;
      }
    }
    
    // Wait 2 seconds before polling again
    await new Promise(r => setTimeout(r, 2000));
  }

  const fate = await describeUserOpFate(opHash, rpcUrl);
  fate.dryRun = await dryRunSentOp(opHash);
  fate.secondOpinion = await bundlerSecondOpinion(opHash);
  console.error(`[Bundler] second opinion: ${fate.secondOpinion}`);
  console.error(`[Bundler] UserOp ${opHash} not mined in ${timeoutMs}ms. status=${fate.status} knownToBundler=${fate.known} ${fate.detail} dryRun=${fate.dryRun}`);
  const err = new Error(`Timeout waiting for UserOp ${opHash} to be mined (bundler status: ${fate.status || 'unknown'}, ${fate.known ? 'still known to the bundler' : 'no longer known to the bundler'})`);
  err.code = 'USEROP_TIMEOUT';
  err.opHash = opHash;
  err.fate = fate;
  throw err;
}

module.exports = {
  toHex,
  packUserOp,
  encodeERC7579Single,
  encodeERC7579Batch,
  encodeUniswapSwap,
  encodeERC20Transfer,
  getDynamicGasFees,
  estimateUserOperationGas,
  sendUserOperation,
  buildAndSendAgentOp,
  waitForUserOp
};

/** The paymaster the user chose was refused (estimation or send). Nothing was sent; the caller may offer ETH instead. */
class PaymasterRejectedError extends Error {
  constructor(detail) {
    super('The paymaster could not sponsor this operation.');
    this.name = 'PaymasterRejectedError';
    this.code = 'PAYMASTER_REJECTED';
    this.detail = String(detail || '').slice(0, 300);
  }
}

/**
 * Builds, signs, and sends a UserOp for an AI agent session key.
 *
 * @param {ethers.Wallet}   agentWallet
 * @param {ethers.Provider} provider
 * @param {string}          smartAccountAddress
 * @param {string}          callData          - ERC-7579 encoded callData
 * @param {string}          entryPointAddress
 * @param {string}          validatorAddress  - SmartSessions module address (nonce key validator)
 * @param {bigint}          nonce
 * @param {string}          bundlerUrl
 * @param {object|null}     paymasterRoute    - Result from paymasterRouter.resolvePaymasterRoute().
 *                                             Pass null to skip paymaster (pure native path).
 * @param {{validatorType:'smart-sessions', permissionId:string}} sessionInfo
 *                                             Agents use the SmartSessions nonce key and a 98-byte USE
 *                                             signature returned whole by the signing service.
 */
async function buildAndSendAgentOp(
  agentWallet,
  provider,
  smartAccountAddress,
  callData,
  entryPointAddress,
  validatorAddress,
  nonce,
  bundlerUrl,
  paymasterRoute = null,
  sessionInfo
) {
    if (sessionInfo?.validatorType !== 'smart-sessions' || !/^0x[0-9a-fA-F]{64}$/.test(sessionInfo.permissionId || '')) {
        throw new Error('Only Smart Sessions agents can send transactions.');
    }
    const { maxPriorityFeePerGas, maxFeePerGas } = await getDynamicGasFees(provider, bundlerUrl);

    const rpcUserOp = {
        sender: smartAccountAddress,
        nonce: toHex(nonce),
        factory: "0x",
        factoryData: "0x",
        callData,
        callGasLimit: "0x0",
        verificationGasLimit: "0x0",
        preVerificationGas: "0x0",
        maxFeePerGas: toHex(maxFeePerGas),
        maxPriorityFeePerGas: toHex(maxPriorityFeePerGas),
        // Apply paymaster fields from the waterfall router (Route A = token, Route B/null = 0x)
        paymaster: paymasterRoute?.paymaster || "0x",
        paymasterVerificationGasLimit: paymasterRoute?.paymasterVerificationGasLimit || "0x",
        paymasterPostOpGasLimit: paymasterRoute?.paymasterPostOpGasLimit || "0x",
        paymasterData: paymasterRoute?.paymasterData || "0x",
        // Estimation stub: SmartSessions USE layout
        signature: getStubSignature({ nonce: toHex(nonce) }, { permissionId: sessionInfo.permissionId })
    };

    let usePaymaster = rpcUserOp.paymaster && rpcUserOp.paymaster !== "0x";
    let est;

    try {
        try {
            est = await estimateUserOperationGas(rpcUserOp, bundlerUrl);
        } catch (e) {
            if (usePaymaster) {
                // Never switch to ETH behind the user's back: they were shown (and approved) the paymaster.
                console.warn("Paymaster estimation failed:", e.message);
                throw new PaymasterRejectedError(e.message);
            }
            throw e; // Native estimation failed
        }
        
        if (usePaymaster) {
            // Apply buffers and minimums for paymaster approach
            let callGasWithMargin = (BigInt(est.callGasLimit) * 15n) / 10n;
            let vgfWithMargin = (BigInt(est.verificationGasLimit) * 15n) / 10n;
            let pvgWithMargin = (BigInt(est.preVerificationGas) * 15n) / 10n;

            if (callGasWithMargin < 500000n) callGasWithMargin = 500000n;
            if (vgfWithMargin < 500000n) vgfWithMargin = 500000n;

            rpcUserOp.callGasLimit = toHex(callGasWithMargin);
            rpcUserOp.verificationGasLimit = toHex(vgfWithMargin);
            rpcUserOp.preVerificationGas = toHex(pvgWithMargin);
        } else {
            // Normal native payment approach with no buffer and required gas fees only
            let nativeCallGas = BigInt(est.callGasLimit);
            let nativeVgf = BigInt(est.verificationGasLimit);
            let nativePvg = BigInt(est.preVerificationGas);

            // Bundlers often have strict floor rules, ensure we don't fall below them
            if (nativeVgf < 100000n) nativeVgf = 100000n;
            if (nativePvg < 50000n) nativePvg = 50000n;

            rpcUserOp.callGasLimit = toHex(nativeCallGas);
            rpcUserOp.verificationGasLimit = toHex(nativeVgf);
            rpcUserOp.preVerificationGas = toHex(nativePvg);
        }
    } catch (estErr) {
        console.error("Gas estimation failed:", estErr.message);
        throw new Error("Gas estimation failed: " + estErr.message);
    }

    const packedOp = packUserOp(rpcUserOp);
    const entryPoint = new ethers.Contract(
        entryPointAddress,
        ['function getUserOpHash(tuple(address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp) view returns (bytes32)'],
        provider
    );
    const userOpHash = await entryPoint.getUserOpHash(packedOp);

    // The signing service returns the complete SmartSessions USE signature:
    // 0x00 || permissionId (32) || raw ECDSA over userOpHash (65)
    const full = await agentWallet.signUserOp(packedOp);
    const bytes = ethers.getBytes(full);
    if (bytes.length !== 98 || bytes[0] !== 0
        || ethers.hexlify(bytes.slice(1, 33)).toLowerCase() !== String(sessionInfo.permissionId).toLowerCase()
        || ethers.recoverAddress(userOpHash, ethers.hexlify(bytes.slice(33))).toLowerCase() !== agentWallet.address.toLowerCase()) {
        throw new Error('Signing service and transaction configuration do not match.');
    }
    rpcUserOp.signature = full;

    try {
        const opHash = await sendUserOperation(rpcUserOp, bundlerUrl);
        try { rememberSentOp(opHash, packUserOp(rpcUserOp), entryPointAddress, provider, { ...rpcUserOp }, bundlerUrl); } catch {}
        return opHash;
    } catch (e) {
        if (usePaymaster && e.message && (/AA3\d/.test(e.message) || e.message.toLowerCase().includes("paymaster"))) {
            console.warn("sendUserOperation failed with a paymaster error:", e.message);
            throw new PaymasterRejectedError(e.message);
        }
        throw e;
    }
}

module.exports.PaymasterRejectedError = PaymasterRejectedError;
