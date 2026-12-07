import React, { useState, useEffect } from 'react';
import { ethers } from 'ethers';
import { useAppContext } from '../context/AppContext';
import { ERC20_ABI } from '../utils/abis';
import { toHex, packUserOp, encodeERC7579Single } from '../utils/helpers';
import { getEntryPointNonce, getAccountChainState } from '../utils/backendApi';
import { computeUserOpHash } from '../utils/userOpHash';
import { sendUserOperation, estimateUserOperationGas, getDynamicGasFees, applyBufferedGasEstimate } from '../utils/bundler';
import { useToast } from '../context/ToastContext';
import { Fuel, ShieldCheck, Zap, Info, ArrowUpRight, CheckCircle2, Lock, RefreshCw } from 'lucide-react';
import { GlassCard, IconTile, Chip } from '../components/glass';
import { getFriendlyErrorMessage } from '../utils/errors';
import { ActionTag } from '../constants/actionTags';

export default function PaymasterView() {
  const { 
    provider, signer, smartAccountAddress, paymasterAddress, env,
    saETHBalance, saEntryPointDeposit,
    trackOp, setCurrentView, setGlobalLoading, chainId, nativeToken,
    sharedDataCache, refreshPaymasterAllowance, refreshAllData
  } = useAppContext();
  const toast = useToast();

  const [approveAmount, setApproveAmount] = useState('10');
  const [approving, setApproving] = useState(false);
  const [refreshingPaymasterData, setRefreshingPaymasterData] = useState(false);
  const allowanceKey = smartAccountAddress && chainId ? `${chainId}:${smartAccountAddress.toLowerCase()}` : null;
  const allowanceEntry = allowanceKey ? sharedDataCache.paymasterAllowance?.[allowanceKey] : null;
  const currentAllowance = allowanceEntry?.data || '0.00';
  const allowanceLoading = Boolean(allowanceEntry?.loading);

  useEffect(() => {
    if (!allowanceEntry?.data && !allowanceEntry?.loading) {
      void refreshPaymasterAllowance();
    }
  }, [allowanceEntry?.data, allowanceEntry?.loading, refreshPaymasterAllowance]);

  const handleRefreshPaymasterData = async () => {
    setRefreshingPaymasterData(true);
    try {
      await Promise.allSettled([
        refreshAllData({ force: true }),
        refreshPaymasterAllowance({ force: true }),
      ]);
    } finally {
      setRefreshingPaymasterData(false);
    }
  };

  const handleApprovePaymaster = async () => {
    const targetToken = env.USDC_TOKEN;
    if (!smartAccountAddress || !approveAmount || !signer || !paymasterAddress || !targetToken) {
      toast.error("Missing inputs: Smart Account, Paymaster, or USDC Token address.");
      return;
    }
    setApproving(true);
    setGlobalLoading(true, "Approving Paymaster via Smart Account...");
    try {
      const { maxPriorityFeePerGas, maxFeePerGas } = await getDynamicGasFees(provider, chainId);

      const totalGasLimit = 150000n + 150000n + 50000n;
      const requiredPrefundWei = totalGasLimit * maxFeePerGas;
      const requiredPrefundEth = parseFloat(ethers.formatEther(requiredPrefundWei));

      const saBalanceEth = parseFloat(ethers.formatEther(saETHBalance || "0"));
      // The EntryPoint deposit is not tracked by the backend; read it once here, at the moment the user acts.
      let depositWei = saEntryPointDeposit || "0";
      try {
        const state = await getAccountChainState({ smartAccountAddress, chainId, force: true });
        if (state?.entryPointDepositWei != null) depositWei = String(state.entryPointDepositWei);
      } catch (depositError) {
        console.warn("Could not read the EntryPoint deposit; using the balance only:", depositError);
      }
      const saDepositEth = parseFloat(ethers.formatEther(depositWei));
      const totalAvailableEth = saBalanceEth + saDepositEth;

      if (totalAvailableEth < requiredPrefundEth) {
        toast.error(
          `Insufficient ${nativeToken} for prefund! The EntryPoint requires your Smart Account to have at least ${requiredPrefundEth.toFixed(4)} ${nativeToken} to cover the worst-case gas cost of this transaction. You currently have ${totalAvailableEth.toFixed(4)} ${nativeToken} total (Balance + Deposit). Please deposit more ${nativeToken} into your Smart Account first.`
        );
        setApproving(false);
        setGlobalLoading(false);
        return;
      }

      const parsedAmount = ethers.parseUnits(approveAmount, 6); // USDC uses 6 decimals
      
      const erc20 = new ethers.Interface(ERC20_ABI);
      const inner = erc20.encodeFunctionData("approve", [paymasterAddress, parsedAmount]);
      
      const callData = encodeERC7579Single(targetToken, 0n, inner);

      const nonce = await getEntryPointNonce({ smartAccountAddress, chainId, key: 0 });

      const userOp = {
        sender: smartAccountAddress,
        nonce: toHex(nonce),
        factory: "0x", 
        factoryData: "0x",
        callData: callData,
        callGasLimit: "0x0", 
        verificationGasLimit: "0x0",
        preVerificationGas: "0x0",
        maxFeePerGas: toHex(maxFeePerGas),
        maxPriorityFeePerGas: toHex(maxPriorityFeePerGas),
        paymaster: "0x",
        paymasterVerificationGasLimit: "0x",
        paymasterPostOpGasLimit: "0x",
        paymasterData: "0x",
        signature: "0x"
      };

      try {
        const est = await estimateUserOperationGas(userOp, chainId);
        applyBufferedGasEstimate(userOp, est);
      } catch (err) {
        console.warn("Estimation failed, using defaults", err);
        userOp.callGasLimit = toHex(150000);
        userOp.verificationGasLimit = toHex(150000);
        userOp.preVerificationGas = toHex(50000);
      }

      const hash = computeUserOpHash(packUserOp(userOp), env.ENTRY_POINT, chainId);
      userOp.signature = await signer.signMessage(ethers.getBytes(hash));

      toast.info("Sending UserOp to approve Gas Sponsorship...");
      const opHash = await sendUserOperation(userOp, chainId);

      trackOp(opHash, 'USDC Gas Sponsorship Approval', { calldata: userOp.callData, tags: [ActionTag.PAYMASTER_APPROVAL] });
      toast.withAction(
        'UserOp submitted to bundler!',
        'View in History →',
        () => setCurrentView('history'),
        'info'
      );
    } catch (err) {
      console.error("Paymaster approval failed:", err);
      if (err.code === 4001) toast.error("Transaction rejected by user");
      else toast.error(getFriendlyErrorMessage(err, "We could not approve gas sponsorship. Please check balances and try again."));
    } finally {
      setApproving(false);
      setGlobalLoading(false);
    }
  };

  return (
    <div className="wc-page">

        {/* Header Breadcrumb & Status */}
        <div className="wc-page-head">
          <div className="wc-title-row">
            <IconTile icon={Fuel} />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="wc-h1">Gas Sponsorship</h1>
                <Chip tone="brand" mono>
                  ERC-4337 v0.7
                </Chip>
              </div>
              <p className="wc-sub mt-1">Paymaster token settlement & gas abstraction</p>
            </div>
          </div>

          <div className="wc-pill">
            <span className="wc-dot wc-dot--pulse" aria-hidden="true"></span>
            <span className="wc-pill__key">Paymaster:</span>
            <span>
              {paymasterAddress ? `${paymasterAddress.slice(0, 6)}...${paymasterAddress.slice(-4)}` : 'Connecting...'}
            </span>
          </div>
        </div>

        <div className="wc-grid">
          {/* Left: explainer + allowance readout */}
          <div className="wc-col-6 wc-stack">
            {/* Informational Hero Banner */}
            <GlassCard className="wc-hero-note">
              <IconTile icon={Zap} size="sm" />
              <div className="space-y-2">
                <h2 className="wc-h2">
                  <span>Gasless Execution via USDC Settlement</span>
                </h2>
                <p>
                  Enable <strong>Gas Sponsorship</strong> to sponsor transaction fees directly using <span className="wc-em-brand">USDC</span> instead of holding native <span className="wc-em wc-mono">{nativeToken || 'ETH'}</span>. Granting an allowance lets the Paymaster deduct exact fee equivalents atomically per UserOperation with zero gas markups.
                </p>
                <button
                  type="button"
                  onClick={handleRefreshPaymasterData}
                  disabled={refreshingPaymasterData || allowanceLoading}
                  className="wc-btn wc-btn--secondary wc-btn--sm !mt-4"
                >
                  <RefreshCw className={`${refreshingPaymasterData || allowanceLoading ? 'animate-spin' : ''}`} />
                  <span>{refreshingPaymasterData || allowanceLoading ? 'Refreshing data...' : 'Refresh gas data'}</span>
                </button>
              </div>
            </GlassCard>

            {/* Allowance Telemetry Meter */}
            <GlassCard>
              <div className="wc-card-head">
                <div className="wc-card-head__title">
                  <IconTile icon={ShieldCheck} size="sm" />
                  <div>
                    <h2>Effective Paymaster Allowance</h2>
                    <small>Available gas fee sponsorship buffer</small>
                  </div>
                </div>
              </div>
              <div className="wc-readout">
                <span className="wc-label uppercase tracking-wider">USDC</span>
                <div className="flex items-baseline gap-2 text-right">
                  <span className="wc-amount--xl tabular-nums">
                    {Number(currentAllowance).toFixed(2)}
                  </span>
                  <span className="text-sm font-bold wc-mono wc-muted">USDC</span>
                </div>
              </div>
            </GlassCard>
          </div>

          {/* Right: Main Sponsorship Interactive Card */}
          <GlassCard className="wc-col-6 flex flex-col gap-5">
            {/* Form Controls */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label htmlFor="approveAmount" className="wc-h2">
                  Update USDC Allowance
                </label>
                <div className="flex items-center gap-1.5">
                  {['5', '10', '25', '50'].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setApproveAmount(preset)}
                      className={`wc-chip-btn ${
                        approveAmount === preset
                          ? 'is-active'
                          : ''
                      }`}
                    >
                      +{preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="wc-input-wrap">
                <input 
                  id="approveAmount"
                  type="number" 
                  step="any"
                  min="0"
                  placeholder="10.00" 
                  value={approveAmount} 
                  onChange={e => setApproveAmount(e.target.value)} 
                  className="wc-input wc-input--lg"
                />
                <div className="wc-input-suffix">
                  <Chip tone="brand" mono>
                    USDC
                  </Chip>
                </div>
              </div>

              <div className="flex items-start gap-2 pt-1 text-[12.5px] wc-muted leading-relaxed">
                <Info className="w-4 h-4 mt-0.5 shrink-0" />
                <span>
                  Maximum USDC the Paymaster can deduct for UserOps over time. Funds remain under your smart account custody until an actual transaction executes.
                </span>
              </div>
            </div>

            {/* Action Button */}
            <div className="mt-auto">
              <button 
                type="button"
                onClick={handleApprovePaymaster} 
                disabled={approving || !approveAmount || parseFloat(approveAmount) <= 0}
                className="wc-btn wc-btn--block !min-h-[52px]"
              >
                {approving ? (
                  <>
                    <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
                    <span>Approving USDC via Smart Account...</span>
                  </>
                ) : (
                  <>
                    <Fuel className="w-4 h-4" />
                    <span>Approve Gas Sponsorship</span>
                    <ArrowUpRight className="w-4 h-4 opacity-75" />
                  </>
                )}
              </button>
            </div>
          </GlassCard>
        </div>

        {/* Verification Protocol Badges */}
        <div className="wc-badge-row">
          <Chip tone="success">
            <CheckCircle2 />
            <span>ERC-7579 Scoped Execution</span>
          </Chip>
          <Chip tone="success">
            <Lock />
            <span>Non-Custodial Escrow</span>
          </Chip>
          <Chip tone="success">
            <Zap />
            <span>Zero Native Gas Required</span>
          </Chip>
        </div>

    </div>
  );
}
