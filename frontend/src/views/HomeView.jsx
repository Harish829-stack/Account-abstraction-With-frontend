import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ethers } from "ethers";
import { useAppContext } from "../context/AppContext";
import { useToast } from "../context/ToastContext";
import {
  shortenAddress,
  toHex,
  getEthPriceInUsd,
  packUserOp,
  encodeERC7579Single,
  buildAndSendAccountOp,
  getAccountFactoryArgs,
} from "../utils/helpers";
import { SMART_SESSIONS } from "../utils/nexus";
import {
  sendUserOperation,
  estimateUserOperationGas,
  getDynamicGasFees,
  applyBufferedGasEstimate,
  getUserOpReceipt,
} from "../utils/bundler";
import { SmartAccountABI } from "../utils/abis";
import { getSwapQuote, getAccountChainState, getEntryPointNonce } from "../utils/backendApi";
import { computeUserOpHash } from "../utils/userOpHash";
import { getDefaultChainName, getSupportedChains } from "../config/chains";
import { getFriendlyErrorMessage } from "../utils/errors";
import { ActionTag } from "../constants/actionTags";
import {
  CheckCircle2,
  XCircle,
  ArrowRight,
  ArrowUpRight,
  RefreshCw,
  TrendingUp,
  Activity,
  Wallet,
  Box,
  BarChart3,
  ChevronDown,
  ArrowDown,
  Puzzle,
  Fuel,
  MapPin,
  Key,
  Users,
  Fingerprint,
  Check,
  ChevronRight,
  Copy,
  MoreVertical,
  Vault,
  ShieldCheck,
} from "lucide-react";

import {
  SmartVaultPortfolioWidget,
  ChainlinkPricesWidget,
  AaveV3Widget,
} from "../components/DashboardFinancialWidgets";
import AgentDemoView from "../components/AgentDemoView";
import { GlassCard, IconTile, Chip } from "../components/glass";

// ─── Connected Dashboard ──────────────────────────────────────────────────────
function ConnectedDashboard() {
  const {
    eoaAddress,
    eoaETHBalance,
    eoaUSDCBalance,
    smartAccountAddress,
    smartAccountStatus,
    isSmartAccountDeployed,
    saETHBalance,
    saUSDCBalance,
    paymasterAddress,
    setCurrentView,
    refreshAllData,
    signer,
    provider,
    env,
    chainId,
    nativeToken,
    trackOp,
    setGlobalLoading,
    loadingModules,
  } = useAppContext();
  const toast = useToast();
  const uniswapRouter = env.UNISWAP_ROUTER || "";
  const uniswapQuoter = env.UNISWAP_QUOTER || "";
  const wethToken = env.WETH_TOKEN || "";
  const [refreshing, setRefreshing] = useState(false);

  // Swap state
  const [swapAmount, setSwapAmount] = useState("0.001");
  const [swapping, setSwapping] = useState(false);
  const [usePmForSwap, setUsePmForSwap] = useState(false);
  const [selectedGasToken, setSelectedGasToken] = useState(
    env?.USDC_TOKEN || "",
  );

  const trackedTokens = [
    { symbol: "USDC", address: env?.USDC_TOKEN, decimals: 6 },
  ].filter((t) => t.address);

  const [ethPrice, setEthPrice] = useState(3300);
  const [estimatedUsdcOutput, setEstimatedUsdcOutput] = useState("0.00");
  const [isEstimatingOutput, setIsEstimatingOutput] = useState(false);
  const [showSwapModal, setShowSwapModal] = useState(false);
  const [showSellDropdown, setShowSellDropdown] = useState(false);
  const [showBuyDropdown, setShowBuyDropdown] = useState(false);

  // Refs so fetchQuote closure always has the latest values without making
  // provider/ethPrice reactive dependencies (which caused the 429 storm).
  const ethPriceRef = useRef(ethPrice);
  useEffect(() => { ethPriceRef.current = ethPrice; }, [ethPrice]);

  useEffect(() => {
    const loadPrice = async () => {
      const price = await getEthPriceInUsd(chainId);
      setEthPrice(price);
    };
    // Load once on mount; re-runs only if provider identity changes (wallet connect/switch)
    if (chainId) loadPrice();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainId]);

  useEffect(() => {
    const fetchQuote = async () => {
      const _ethPrice = ethPriceRef.current;
      if (!chainId || !swapAmount || parseFloat(swapAmount) <= 0) {
        setEstimatedUsdcOutput("0.00");
        return;
      }
      setIsEstimatingOutput(true);
      try {
        const out = await getSwapQuote({ chainId, amountInWei: ethers.parseEther(swapAmount).toString() });
        if (out == null) throw new Error("No quote available.");
        setEstimatedUsdcOutput(ethers.formatUnits(BigInt(out), 6));
      } catch {
        const rawOutput = parseFloat(swapAmount) * _ethPrice;
        setEstimatedUsdcOutput(
          rawOutput > 0 && rawOutput < 0.01 ? "< 0.01" : rawOutput.toFixed(2),
        );
      } finally {
        setIsEstimatingOutput(false);
      }
    };

    const delayDebounceFn = setTimeout(() => {
      fetchQuote();
    }, 500);

    return () => clearTimeout(delayDebounceFn);
  }, [
    swapAmount,
    // provider and ethPrice intentionally omitted — read via refs to prevent
    // re-triggering on every background refresh cycle (caused 429 storms)
    env.USDC_TOKEN,
    uniswapQuoter,
    wethToken,
  ]);

  // Stats derived from balances
  const eoaUSDC = parseFloat(ethers.formatUnits(eoaUSDCBalance || "0", 6));
  const saUSDC = parseFloat(ethers.formatUnits(saUSDCBalance || "0", 6));
  const eoaETH = parseFloat(ethers.formatEther(eoaETHBalance || "0"));
  const saETH = parseFloat(ethers.formatEther(saETHBalance || "0"));
  const eoaValueUsd = eoaETH * ethPrice + eoaUSDC;
  const smartValueUsd = saETH * ethPrice + saUSDC;
  const agentIsReady = smartAccountStatus === "agent_ready";
  const smartStatusLabel = agentIsReady
    ? "Agent Ready"
    : isSmartAccountDeployed
    ? "Needs Session Key"
    : "Predicted";
  const isCheckingAgentStatus =
    smartAccountStatus === "checking" || loadingModules;
  const chainLabel = getDefaultChainName();
  const fmtUsdShort = (value) =>
    `$${Number(value || 0).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;

  const handleRefresh = async () => {
    setRefreshing(true);
    await refreshAllData({ force: true });
    setRefreshing(false);
  };

  /**
   * Nexus 1.3.3 activation: one owner user op that deploys the account (first time) and installs the
   * canonical SmartSessions module. Assistants are then created on the Agents screen, where each one
   * gets its own on-chain session (allowlist, per-tx + cumulative limits, expiry).
   */
  const handleActivateAgenticAI = async () => {
    if (!smartAccountAddress || !signer || !eoaAddress) {
      toast.error("Connect your wallet first.");
      return;
    }

    // Safety check: ensure user has some ETH in the predicted address
    if (parseFloat(saETHBalance || "0") < 0.0001) {
      toast.error(
        `Please fund your predicted address ${shortenAddress(
          smartAccountAddress,
        )} with some ${nativeToken} first!`,
      );
      // Copy to clipboard to help the user
      navigator.clipboard.writeText(smartAccountAddress);
      toast.info("Address copied to clipboard!");
      return;
    }

    setGlobalLoading(true, "Activating Agentic AI...");
    try {
      const accountIface = new ethers.Interface(SmartAccountABI);
      let alreadyInstalled = false;
      if (isSmartAccountDeployed) {
        const state = await getAccountChainState({ smartAccountAddress, chainId, force: true });
        alreadyInstalled = Boolean(state?.modules?.ok && state.modules.rawValidators.some((v) => v.toLowerCase() === SMART_SESSIONS.toLowerCase()));
      }
      if (alreadyInstalled) {
        setCurrentView("chatbot");
        return;
      }
      const callData = encodeERC7579Single(
        smartAccountAddress,
        0n,
        accountIface.encodeFunctionData("installModule", [1, SMART_SESSIONS, "0x"]),
      );
      const initCodeObj = isSmartAccountDeployed ? null : getAccountFactoryArgs(eoaAddress);

      const opHash = await buildAndSendAccountOp(
        signer,
        provider,
        smartAccountAddress,
        callData,
        env.ENTRY_POINT,
        env.K1_VALIDATOR,
        chainId,
        initCodeObj,
      );
      trackOp(opHash, "Activate Agentic Wallet", { calldata: callData, tags: [ActionTag.ACCOUNT_ACTIVATION] });
      let receipt;
      for (let attempt = 0; attempt < 45 && !receipt; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        receipt = await getUserOpReceipt(opHash, chainId);
      }
      if (!receipt?.success) throw new Error('Activation failed or is still pending. Check transaction history before retrying.');
      await refreshAllData({ force: true });
      toast.success("Agentic Wallet activated. Create your first assistant to give it permissions.");
      setCurrentView("chatbot");
    } catch (err) {
      console.error("Failed to activate Agentic AI:", err);
      toast.error(
        getFriendlyErrorMessage(
          err,
          "We could not activate the agent. Please check your wallet and try again.",
        ),
      );
    } finally {
      setGlobalLoading(false);
    }
  };

  const handleQuickSwap = async () => {
    if (!signer || !smartAccountAddress) {
      toast.error("Connect Smart Account first!");
      return;
    }

    if (!isSmartAccountDeployed) {
      toast.error("Please deploy your Smart Account first to use Quick Swap!");
      return;
    }

    if (usePmForSwap && !paymasterAddress) {
      toast.error(
        "Paymaster address not found! Please set up Paymaster first.",
      );
      return;
    }

    if (parseFloat(saETHBalance || "0") < parseFloat(swapAmount || "0.001")) {
      toast.error(`Not enough ${nativeToken} in Smart Account to swap!`);
      return;
    }

    setSwapping(true);
    setGlobalLoading(true, `Swapping ${nativeToken} to USDC...`);
    try {
      if (!uniswapRouter || !wethToken || !env.USDC_TOKEN) {
        throw new Error(
          "Swap token/router addresses are missing from chain config.",
        );
      }
      const amtIn = ethers.parseEther(swapAmount || "0.001");

      // Uniswap V3 exactInputSingle interface
      const swapIface = new ethers.Interface([
        "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) external payable returns (uint256 amountOut)",
      ]);

      const params = {
        tokenIn: wethToken,
        tokenOut: env.USDC_TOKEN,
        fee: 3000,
        recipient: smartAccountAddress,
        amountIn: amtIn,
        amountOutMinimum: 0,
        sqrtPriceLimitX96: 0,
      };

      const innerCallData = swapIface.encodeFunctionData("exactInputSingle", [
        [
          params.tokenIn,
          params.tokenOut,
          params.fee,
          params.recipient,
          params.amountIn,
          params.amountOutMinimum,
          params.sqrtPriceLimitX96,
        ],
      ]);

      const callData = encodeERC7579Single(uniswapRouter, amtIn, innerCallData);

      const nonce = await getEntryPointNonce({ smartAccountAddress, chainId, key: 0 });
      const { maxPriorityFeePerGas, maxFeePerGas } = await getDynamicGasFees(
        provider,
        chainId,
      );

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
        signature: "0x",
      };

      // Try to estimate gas WITHOUT paymaster to bypass paymaster simulation errors
      try {
        const est = await estimateUserOperationGas(userOp, chainId);
        applyBufferedGasEstimate(userOp, est);
      } catch (err) {
        console.warn("Estimation failed, using defaults", err);
      }

      // Attach Paymaster exactly after estimation is done
      if (usePmForSwap) {
        if (!paymasterAddress) throw new Error("Paymaster address not set!");
        userOp.paymaster = paymasterAddress;
        userOp.paymasterVerificationGasLimit = toHex(150000); // enough for safeTransferFrom in validatePaymasterUserOp
        userOp.paymasterPostOpGasLimit = toHex(150000); // enough for 2x Chainlink reads + safeTransfer in postOp
        userOp.paymasterData = selectedGasToken;
      }

      const hash = computeUserOpHash(packUserOp(userOp), env.ENTRY_POINT, chainId);
      userOp.signature = await signer.signMessage(ethers.getBytes(hash));

      toast.info(`Sending UserOp to swap ${nativeToken} for USDC...`);
      const opHash = await sendUserOperation(userOp, chainId);
      toast.success("Bundler accepted the transaction!");

      // Fire and forget — global tracker handles confirmation in background
      trackOp(opHash, `${nativeToken} → USDC Swap`, {
        calldata: userOp.callData,
        tags: [ActionTag.SWAP],
      });
      toast.withAction(
        "Swap submitted to bundler!",
        "View in History →",
        () => setCurrentView("history"),
        "info",
      );
    } catch (err) {
      console.error("Quick swap failed:", err);
      toast.error("Bundler rejected the transaction!");
      if (err.code === 4001) toast.error("Transaction rejected by user");
      else
        toast.error(
          getFriendlyErrorMessage(
            err,
            "We could not submit the swap. Please check balances and try again.",
          ),
        );
    } finally {
      setSwapping(false);
      setGlobalLoading(false);
    }
  };

  return (
    <div className="wc-page">
      {/* BEGIN: Greeting & Header Bar */}
      <section className="wc-page-head">
        <div>
          <h1 className="wc-h1 flex flex-wrap items-center gap-x-2">
            <span>Welcome back,</span>
            <span className="wc-gradient-text">
              {shortenAddress(eoaAddress)}
            </span>
          </h1>
          <p className="wc-sub mt-1 flex items-center gap-2">
            <span>Your Smart Account Dashboard</span>
            <span aria-hidden="true">·</span>
            <span>{chainLabel}</span>
          </p>
        </div>
        <div className="flex items-center gap-4">
          <span className="wc-live hidden sm:inline-flex">
            <span className="wc-dot wc-dot--pulse" aria-hidden="true"></span>
            Live chain data
          </span>
          <button
            className="wc-btn wc-btn--secondary"
            onClick={handleRefresh}
            disabled={refreshing}
          >
            <RefreshCw
              className={`transition-transform duration-700 ${
                refreshing ? "animate-spin" : ""
              }`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>
        </div>
      </section>

      <div className="wc-grid">
        {/* Card 1: Signer Wallet (Connected EOA) */}
        <GlassCard tilt className="wc-col-6 flex flex-col">
          {/* Header */}
          <div className="wc-card-head">
            <div className="wc-card-head__title">
              <IconTile icon={Wallet} />
              <h2>
                Signer Wallet
              </h2>
            </div>
            <Chip tone="success" dot pulse>
              Connected
            </Chip>
          </div>

          {/* 2x2 Currency Grid */}
          <div className="grid grid-cols-2 gap-3">
            {/* ETH Card */}
            <div className="wc-tile">
              <div className="flex items-center justify-between mb-1">
                <span className="wc-label uppercase tracking-wide">
                  {nativeToken}
                </span>
                <button
                  type="button"
                  className="wc-copy-btn"
                >
                  <MoreVertical className="w-4 h-4" />
                </button>
              </div>
              <div className="wc-amount wc-num">
                {eoaETH.toFixed(4)}
              </div>
              <p className="text-[11.5px] wc-muted leading-snug mt-1">
                ≈ {fmtUsdShort(eoaETH * ethPrice)} · <span>Native Asset</span>
              </p>
            </div>

            {/* USDC Card */}
            <div className="wc-tile">
              <div className="flex items-center justify-between mb-1">
                <span className="wc-label tracking-wide">
                  USDC
                </span>
                <button
                  type="button"
                  className="wc-copy-btn"
                >
                  <MoreVertical className="w-4 h-4" />
                </button>
              </div>
              <div className="wc-amount wc-num">
                {eoaUSDC.toFixed(2)}
              </div>
              <p className="text-[11.5px] wc-muted leading-snug mt-1">
                {fmtUsdShort(eoaUSDC)} · <span>ERC20 Token</span>
              </p>
            </div>
          </div>

          {/* Footer Info */}
          <div className="mt-auto pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs wc-muted wc-mono">
            <div className="flex items-center gap-1.5">
              <span className="wc-text">
                {shortenAddress(eoaAddress)}
              </span>
              <button
                className="wc-copy-btn"
                onClick={() => {
                  navigator.clipboard.writeText(eoaAddress);
                  toast.success("Signer EOA Copied!");
                }}
              >
                <Copy size={13} />
              </button>
            </div>
            <span className="wc-text">
              Est. ~{fmtUsdShort(eoaValueUsd)}
            </span>
          </div>
        </GlassCard>

        {/* Card 2: Smart Vault */}
        <GlassCard
          tilt
          className={`wc-col-6 flex flex-col ${
            smartAccountAddress
              ? ""
              : "opacity-80"
          }`}
        >
          {/* Header */}
          <div className="wc-card-head flex-wrap">
            <div className="wc-card-head__title">
              <IconTile icon={Vault} />
              <h2>
                Smart Vault
              </h2>
            </div>

            {agentIsReady ? (
              <Chip tone="success" dot pulse>
                <span>{smartStatusLabel}</span>
              </Chip>
            ) : isCheckingAgentStatus ? (
              <Chip tone="info" dot pulse>
                <span>Checking Status</span>
              </Chip>
            ) : (
              <button
                className="wc-btn wc-btn--sm"
                onClick={handleActivateAgenticAI}
              >
                {smartAccountStatus === "predicted"
                  ? "Activate Agent"
                  : "Finish Setup"}
              </button>
            )}
          </div>

          {/* Inner Content based on Deployment */}
          {isSmartAccountDeployed ? (
            <div className="grid grid-cols-2 gap-3">
              {/* ETH Card */}
              <div className="wc-tile">
                <div className="flex items-center justify-between mb-1">
                  <span className="wc-label uppercase tracking-wide">
                    {nativeToken}
                  </span>
                  <button
                    type="button"
                    className="wc-copy-btn"
                  >
                    <MoreVertical className="w-4 h-4" />
                  </button>
                </div>
                <div className="wc-amount wc-num">
                  {saETH.toFixed(4)}
                </div>
                <p className="text-[11.5px] wc-muted leading-snug mt-1">
                  ≈ {fmtUsdShort(saETH * ethPrice)} · <span>Native Asset</span>
                </p>
              </div>

              {/* USDC Card */}
              <div className="wc-tile">
                <div className="flex items-center justify-between mb-1">
                  <span className="wc-label tracking-wide">
                    USDC
                  </span>
                  <button
                    type="button"
                    className="wc-copy-btn"
                  >
                    <MoreVertical className="w-4 h-4" />
                  </button>
                </div>
                <div className="wc-amount wc-num">
                  {saUSDC.toFixed(2)}
                </div>
                <p className="text-[11.5px] wc-muted leading-snug mt-1">
                  {fmtUsdShort(saUSDC)} · <span>ERC20 Token</span>
                </p>
              </div>
            </div>
          ) : (
            <div className="wc-tile">
              <p className="text-sm wc-muted mb-2">
                Predicted address. Fund it with {nativeToken} to pre-load gas,
                then activate.
              </p>
              {saETH > 0 && (
                <div className="mt-2">
                  <div className="wc-label uppercase tracking-wider mb-1">
                    {nativeToken} (pre-funded)
                  </div>
                  <div className="wc-amount wc-num">
                    {saETH.toFixed(4)}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Footer Info */}
          <div className="mt-auto pt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs wc-muted wc-mono">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`wc-dot ${
                  agentIsReady ? "wc-dot--pulse" : "wc-dot--muted"
                }`}
                aria-hidden="true"
              ></span>
              {smartAccountAddress ? (
                <>
                  <span className="wc-text truncate">
                    {shortenAddress(smartAccountAddress)}
                  </span>
                  <button
                    className="wc-copy-btn"
                    onClick={() => {
                      navigator.clipboard.writeText(smartAccountAddress);
                      toast.success("Smart Vault Address Copied!");
                    }}
                  >
                    <Copy size={13} />
                  </button>
                </>
              ) : (
                <span className="wc-skeleton inline-block px-2 text-transparent">Loading...</span>
              )}
            </div>
            <span className="wc-text shrink-0">
              Est. ~{fmtUsdShort(smartValueUsd)}
            </span>
          </div>
        </GlassCard>

        <GlassCard className="wc-col-12 wc-policy">
          <div className="wc-policy__body">
            <div className="flex items-center gap-4 min-w-0">
              <IconTile icon={ShieldCheck} />
              <div className="min-w-0">
                <span className="wc-eyebrow mb-1">
                  Non-custodial Policy
                </span>
                <h2 className="wc-h2 mb-1">
                  AI Agent Policy & Access Control
                </h2>
                <p className="text-[13.5px] wc-muted leading-relaxed max-w-4xl">
                  Your smart account keeps custody. Session-key automation only
                  uses the scoped permissions already managed by this platform.
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] wc-mono wc-brand-ink">
                  <span>Enforced via ERC-7579 scoped Session Key Validator</span>
                  <span aria-hidden="true">·</span>
                  <span>On-chain non-custodial architecture</span>
                </div>
              </div>
            </div>
            {agentIsReady ? (
              <button
                className="wc-chip wc-chip--success"
                onClick={() => setCurrentView("chatbot")}
              >
                <span className="wc-dot wc-dot--pulse" aria-hidden="true"></span>
                Agent Active
              </button>
            ) : (
              <button
                className="wc-btn"
                onClick={handleActivateAgenticAI}
              >
                Activate Agent
                <ChevronRight size={16} />
              </button>
            )}
          </div>
        </GlassCard>

        <SmartVaultPortfolioWidget />
        <ChainlinkPricesWidget />
        <AaveV3Widget />
      </div>

      {/* ── Quick Swap Modal ────────────────────────────── */}
      {showSwapModal &&
        createPortal(
          <div
            onClick={() => {
              setShowSwapModal(false);
              setShowSellDropdown(false);
              setShowBuyDropdown(false);
            }}
            className="wc-overlay fixed inset-0 z-[9999] flex items-center justify-center p-4"
          >
            <div
              onClick={(e) => {
                e.stopPropagation();
                // close dropdowns if clicking elsewhere in modal
                setShowSellDropdown(false);
                setShowBuyDropdown(false);
              }}
              className="wc-dialog w-full max-w-[440px] p-4"
            >
              {/* Modal Header */}
              <div className="flex items-center justify-between pb-4 px-2">
                <div className="wc-h2 text-lg">Swap</div>
                <button
                  onClick={() => setShowSwapModal(false)}
                  className="wc-copy-btn !w-9 !h-9"
                >
                  <XCircle size={22} />
                </button>
              </div>

              {/* Sell Card */}
              <div className="wc-swap__box relative">
                <div className="wc-label uppercase tracking-wider mb-2">
                  Sell
                </div>
                <div className="flex items-center justify-between">
                  <input
                    type="number"
                    placeholder="0"
                    value={swapAmount}
                    onChange={(e) => setSwapAmount(e.target.value)}
                    className="wc-swap__amount"
                  />

                  <div className="relative z-20">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowSellDropdown(!showSellDropdown);
                        setShowBuyDropdown(false);
                      }}
                      className="wc-swap__token"
                    >
                      <span className="w-6 h-6 rounded-full bg-[image:var(--brand-gradient-diag)] grid place-items-center">
                        <svg viewBox="0 0 32 32" width="14" height="14">
                          <path
                            d="M15.925 23.969L15.875 24.02l-9.819-5.799L15.925 32l9.897-13.78-9.897 5.749z"
                            fill="#fff"
                            opacity="0.6"
                          />
                          <path
                            d="M16.075 23.969l9.897-5.749-9.897-4.426v10.175z"
                            fill="#fff"
                            opacity="0.4"
                          />
                          <path
                            d="M15.925 13.794L6.056 18.22l9.869 4.426v-8.852z"
                            fill="#fff"
                            opacity="0.8"
                          />
                          <path
                            d="M15.925 0L6.056 16.485l9.869 4.373V0z"
                            fill="#fff"
                          />
                          <path
                            d="M16.075 0v20.858l9.897-4.373L16.075 0z"
                            fill="#fff"
                            opacity="0.6"
                          />
                          <path
                            d="M15.925 20.858l-9.869-4.373L15.925 0v20.858z"
                            fill="#fff"
                            opacity="0.4"
                          />
                        </svg>
                      </span>
                      <span>
                        {nativeToken}
                      </span>
                      <ChevronDown size={14} className="wc-muted" />
                    </button>

                    {/* Sell Dropdown */}
                    {showSellDropdown && (
                      <div className="wc-swap__menu">
                        <div className="flex items-center gap-2 p-2 rounded-lg cursor-pointer wc-text hover:bg-[color:var(--brand-hover)] transition-colors">
                          <span className="w-6 h-6 rounded-full bg-[image:var(--brand-gradient-diag)] grid place-items-center">
                            <svg viewBox="0 0 32 32" width="14" height="14">
                              <path
                                d="M15.925 0L6.056 16.485l9.869 4.373V0z"
                                fill="#fff"
                              />
                              <path
                                d="M16.075 0v20.858l9.897-4.373L16.075 0z"
                                fill="#fff"
                                opacity="0.6"
                              />
                            </svg>
                          </span>
                          <span className="font-bold">
                            {nativeToken}
                          </span>
                        </div>
                        <div className="mt-2 pt-2 border-t border-[color:var(--hairline)] text-center text-xs wc-muted">
                          More currencies coming soon
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <div className="text-xs wc-muted wc-mono mt-1">
                  ${(parseFloat(swapAmount || 0) * ethPrice).toFixed(2)}
                </div>
              </div>

              {/* Overlapping Arrow */}
              <div className="h-1 flex justify-center relative z-10">
                <div className="wc-swap__arrow">
                  <ArrowDown size={14} />
                </div>
              </div>

              {/* Buy Card */}
              <div className="wc-swap__box relative">
                <div className="wc-label uppercase tracking-wider mb-2">
                  Buy
                </div>
                <div className="flex items-center justify-between">
                  {isEstimatingOutput ? (
                    <div className="wc-skeleton text-3xl font-mono font-bold text-transparent px-2">
                      ...
                    </div>
                  ) : (
                    <input
                      type="number"
                      readOnly
                      value={parseFloat(estimatedUsdcOutput || 0).toFixed(2)}
                      className="wc-swap__amount"
                    />
                  )}

                  <div className="relative z-15">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowBuyDropdown(!showBuyDropdown);
                        setShowSellDropdown(false);
                      }}
                      className="wc-swap__token"
                    >
                      <span className="w-6 h-6 rounded-full bg-[color:var(--info-ink)] grid place-items-center">
                        <svg viewBox="0 0 32 32" width="14" height="14">
                          <circle
                            cx="16"
                            cy="16"
                            r="16"
                            fill="#fff"
                            opacity="0.15"
                          />
                          <path
                            d="M20.25 18.91c0-1.84-1.25-2.73-3.92-3.14-1.92-.3-2.31-.77-2.31-1.5 0-.74.67-1.35 2-1.35 1.25 0 2.22.42 2.65.88l1.35-2.07c-.77-.77-2-1.35-3.35-1.5v-2.7h-2.31v2.7c-2 .23-3.65 1.42-3.65 3.35 0 1.92 1.42 2.65 3.85 3.08 2 .35 2.38.92 2.38 1.62 0 .88-.81 1.46-2.08 1.46-1.54 0-2.81-.62-3.42-1.23l-1.42 2.15c.88.92 2.31 1.65 3.96 1.88v2.73h2.31v-2.73c2.08-.27 3.96-1.5 3.96-3.65z"
                            fill="#FFF"
                          />
                        </svg>
                      </span>
                      <span>USDC</span>
                      <ChevronDown size={14} className="wc-muted" />
                    </button>

                    {/* Buy Dropdown */}
                    {showBuyDropdown && (
                      <div className="wc-swap__menu">
                        <div className="flex items-center gap-2 p-2 rounded-lg cursor-pointer wc-text hover:bg-[color:var(--brand-hover)] transition-colors">
                          <span className="w-6 h-6 rounded-full bg-[color:var(--info-ink)] grid place-items-center">
                            <svg viewBox="0 0 32 32" width="14" height="14">
                              <path
                                d="M20.25 18.91c0-1.84-1.25-2.73-3.92-3.14-1.92-.3-2.31-.77-2.31-1.5 0-.74.67-1.35 2-1.35 1.25 0 2.22.42 2.65.88l1.35-2.07c-.77-.77-2-1.35-3.35-1.5v-2.7h-2.31v2.7c-2 .23-3.65 1.42-3.65 3.35 0 1.92 1.42 2.65 3.85 3.08 2 .35 2.38.92 2.38 1.62 0 .88-.81 1.46-2.08 1.46-1.54 0-2.81-.62-3.42-1.23l-1.42 2.15c.88.92 2.31 1.65 3.96 1.88v2.73h2.31v-2.73c2.08-.27 3.96-1.5 3.96-3.65z"
                                fill="#FFF"
                              />
                            </svg>
                          </span>
                          <span className="font-bold">USDC</span>
                        </div>
                        <div className="mt-2 pt-2 border-t border-[color:var(--hairline)] text-center text-xs wc-muted">
                          More currencies coming soon
                        </div>
                      </div>
                    )}
                  </div>
                </div>
                <div className="text-xs wc-muted wc-mono mt-1">
                  ≈ ${parseFloat(estimatedUsdcOutput || 0).toFixed(2)}
                </div>
              </div>

              {/* Paymaster Toggle */}
              <div className="wc-alert flex-col !items-stretch gap-2 my-4 !font-medium">
                <div className="flex items-center gap-2.5">
                  <input
                    type="checkbox"
                    id="pmSwapModalToggle"
                    checked={usePmForSwap}
                    onChange={(e) => setUsePmForSwap(e.target.checked)}
                    className="w-4 h-4 rounded cursor-pointer accent-[color:var(--brand-fill)]"
                  />
                  <label
                    htmlFor="pmSwapModalToggle"
                    className="text-sm wc-text cursor-pointer flex-1 font-semibold"
                  >
                    Sponsor gas with Paymaster
                  </label>
                  <span
                    className={`wc-chip wc-chip--brand wc-chip--mono transition-opacity ${
                      usePmForSwap ? "opacity-100" : "opacity-0"
                    }`}
                  >
                    Gasless
                  </span>
                </div>
                {usePmForSwap && (
                  <div className="flex items-center gap-2.5 pl-7 mt-1">
                    <label className="text-xs wc-muted">Gas Token</label>
                    <select
                      className="wc-select !min-h-0 !py-1.5 !pl-3 !w-auto text-xs"
                      value={selectedGasToken}
                      onChange={(e) => setSelectedGasToken(e.target.value)}
                    >
                      {trackedTokens.map((t) => (
                        <option key={t.symbol} value={t.address}>
                          {t.symbol}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {/* Swap CTA */}
              <button
                className="wc-btn wc-btn--block !text-lg !py-3.5"
                onClick={async () => {
                  await handleQuickSwap();
                  if (!swapping) {
                    setShowSwapModal(false);
                    setShowSellDropdown(false);
                    setShowBuyDropdown(false);
                  }
                }}
                disabled={swapping}
              >
                {swapping ? "Swapping..." : "Swap"}
              </button>
              <div className="text-center mt-3 text-xs wc-muted wc-mono">
                Via Smart Account → Uniswap V3 Router
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

// ─── Landing (Not Connected) ──────────────────────────────────────────────────
function LandingPage() {
  const { connectWallet, isConnecting } = useAppContext();
  const [mockPopupState, setMockPopupState] = useState("hidden"); // hidden, showing, signing, confirmed
  const [activeTab, setActiveTab] = useState("agent");
  const [logs, setLogs] = useState([]);

  useEffect(() => {
    const getRandomHash = () =>
      "0x" +
      Math.random().toString(16).slice(2, 6) +
      "..." +
      Math.random().toString(16).slice(2, 6);

    const getAgentPatterns = () => {
      const aId = getRandomHash();
      const sKey = getRandomHash();
      return [
        `${aId} executed swap on uniswap using ${sKey}`,
        `${aId} blocked for usdc transfer (reason - policy reached)`,
        `${aId} executed deposit on aave yield - +200$`,
        `${aId} executed 45$ transfer .`,
      ];
    };

    const getSessionPatterns = () => {
      const aId = getRandomHash();
      const sKey = getRandomHash();
      return [
        `session key activated for agent ${aId}`,
        `session key revoked`,
        `agent ${aId} executed deposit in aave yield using session key ${sKey}`,
        `agent ${aId} executed swap on uniswap using session key ${sKey}`,
      ];
    };

    const getAccountPatterns = () => {
      const aId = getRandomHash();
      const eoa = getRandomHash();
      return [
        `smart account created using eoa ${eoa}`,
        `smart account approved agent ${aId}`,
        `smart account revoked agent ${aId}`,
      ];
    };

    const resetTimer = window.setTimeout(() => setLogs([]), 0);
    const interval = window.setInterval(() => {
      let patterns = [];
      if (activeTab === "agent") patterns = getAgentPatterns();
      else if (activeTab === "session") patterns = getSessionPatterns();
      else if (activeTab === "account") patterns = getAccountPatterns();

      const randomLog = patterns[Math.floor(Math.random() * patterns.length)];
      setLogs((prev) => {
        const newLogs = [...prev, { id: Date.now(), text: randomLog }];
        if (newLogs.length > 10) return newLogs.slice(newLogs.length - 10);
        return newLogs;
      });
    }, 1500);

    return () => {
      window.clearTimeout(resetTimer);
      window.clearInterval(interval);
    };
  }, [activeTab]);
  const activeChains = getSupportedChains();
  const viewOnlyChains = getSupportedChains({ includeViewOnly: true }).filter(
    (chain) => !chain.isActive,
  );
  const chainNames = activeChains.map((chain) => chain.name);
  const chainLabel =
    chainNames.length > 1
      ? chainNames.join(", ")
      : chainNames[0] || "supported testnets";

  const features = [
    {
      title: "Smart account dashboard",
      body: "See your signer wallet, predicted smart account, deployed status, owner, EntryPoint deposit, and token balances in one place.",
      example: "EOA + Smart Vault balances",
    },
    {
      title: "Agentic session keys",
      body: "Activate a scoped session key module so the agent can prepare routine actions without exposing your owner key.",
      example: "ERC-7579 SmartSessions v1",
    },
    {
      title: "USDC paymaster flows",
      body: "Route UserOps through the paymaster path and test gas sponsorship or ERC-20 gas payment from the app.",
      example: "Gas sponsored by Paymaster",
    },
    {
      title: "Swap, Aave, and portfolio tools",
      body: "Use Uniswap V3 quotes, Aave V3 USDC actions, Chainlink pricing, UserOp history, batch sends, and minting utilities.",
      example: "Swap ETH to USDC",
    },
  ];

  const upcomingFeatures = [
    {
      marker: "01",
      title: "Prebuilt Agent Policies",
      body: "Launch with ready-made policy templates for swaps, transfers, yield moves, and payment agents instead of configuring every permission from scratch.",
      status: "Policy templates",
    },
    {
      marker: "02",
      title: "Scheduled Agent Payments",
      body: "Let agents handle recurring transfers, treasury routines, and subscription-style payments while staying inside user-defined limits.",
      status: "Time-based automation",
    },
    {
      marker: "03",
      title: "Cross-Chain Agent Actions",
      body: "Give an authorized agent controlled permissions across supported chains, with chain-specific limits, gas paths, and UserOp tracking.",
      status: "Multichain execution",
    },
  ];

  const guardrails = [
    [
      "SK",
      "Scoped keys",
      "The agent demo uses a limited key concept instead of asking for your owner key on every move.",
    ],
    [
      "PM",
      "Paymaster aware",
      "Sponsored or token-paid gas stays visible before the UserOperation is sent.",
    ],
    [
      "4337",
      "Bundler path",
      "Actions are packed as ERC-4337 UserOps and tracked after submission.",
    ],
    [
      "HIST",
      "Audit trail",
      "Submitted operations can be followed from the History view after you connect.",
    ],
  ];

  const faqs = [
    [
      "What kind of product is this?",
      "This app is an account abstraction wallet interface. It focuses on smart accounts, modules, paymasters, swaps, Aave actions, balances, and UserOp history.",
    ],
    [
      "Which chains are active right now?",
      `${chainLabel} is the only active network in this platform.`,
    ],
    [
      "Does the agent hold funds?",
      "No. Funds stay in your smart account. The agent flow demonstrates scoped permissions and still shows the proposed move before confirmation.",
    ],
    [
      "What happens after I connect?",
      "The existing HomeView dashboard takes over: wallet cards, smart account activation, portfolio widgets, paymaster data, swap modal, and quick navigation all remain intact.",
    ],
  ];

  const handleMockSign = () => {
    setMockPopupState("signing");
    setTimeout(() => {
      setMockPopupState("confirmed");
      setTimeout(() => {
        setMockPopupState("hidden");
      }, 1500);
    }, 1500);
  };

  return (
    <div className="new-landing-wrap animate-fade-in relative">
      {/* Mock MetaMask Popup */}
      {mockPopupState !== "hidden" && (
        <div className="new-wallet-popover">
          <div className="new-wallet-popover__top">
            <div className="new-wallet-mark">M</div>
            <span>MetaMask</span>
          </div>

          <div className="new-wallet-popover__body">
            {mockPopupState === "showing" && (
              <>
                <h3>Signature Request</h3>
                <p>
                  WalletCopilot is requesting a session key approval for the
                  demo move.
                </p>
                <div className="new-wallet-request">
                  Action: Allow up to $1,000 daily spend
                  <br />
                  Target: 0x4a1…F2c9
                </div>
                <div className="new-wallet-actions">
                  <button onClick={() => setMockPopupState("hidden")}>
                    Reject
                  </button>
                  <button onClick={handleMockSign}>Sign</button>
                </div>
              </>
            )}

            {mockPopupState === "signing" && (
              <div className="new-wallet-state">
                <div className="global-loader-spinner"></div>
                <span>Signing approval...</span>
              </div>
            )}

            {mockPopupState === "confirmed" && (
              <div className="new-wallet-state">
                <div className="new-wallet-success">
                  <Check size={24} />
                </div>
                <span>Confirmed</span>
              </div>
            )}
          </div>
        </div>
      )}
      <header className="new-header">
        <div className="new-bar">
          <a className="new-brand" href="#">
            <span className="new-brand-mark" aria-hidden="true">
              <span></span>
              <span></span>
              <span></span>
            </span>
            <span className="new-word">
              wallet<span>copilot</span>
            </span>
          </a>
          <nav className="new-nav" aria-label="Landing navigation">
            <a href="#chains">Chains</a>
            <a href="#agent-demo">Agent Demo</a>
            <a href="#upcoming">Upcoming</a>
            <a href="#security">Security</a>
            <a href="#faq">FAQ</a>
          </nav>
          <div className="new-header-actions">
            <button
              className="new-icon-button"
              type="button"
              aria-label="Dark mode active"
            >
              <span aria-hidden="true">◐</span>
            </button>
            <button
              className="new-btn new-btn-ghost"
              type="button"
              onClick={connectWallet}
              disabled={isConnecting}
            >
              Sign In
            </button>
            <button
              className="new-btn new-btn-mint"
              type="button"
              onClick={connectWallet}
              disabled={isConnecting}
            >
              {isConnecting ? "Connecting..." : "Launch App"}
            </button>
          </div>
        </div>
      </header>

      <main className="new-main-wrap">
        <section className="new-hero" id="agent-demo">
          <div className="new-phero-inner">
            <div className="new-badge-row">
              <a href="#security" className="new-badge">
                MODULAR SMART ACCOUNTS <ArrowUpRight size={13} />
              </a>
              <a href="#architecture" className="new-badge">
                <span className="new-live-dot"></span> ERC-4337 + ERC-7579
              </a>
              <a href="#agent-demo" className="new-badge">
                <span className="new-live-pill">LIVE</span> AGENT DEMO
              </a>
            </div>
            <h1>
              Say the move.
              <span> It handles the UserOp.</span>
            </h1>
            <p className="new-lede">
              A smart account wallet for the flows this platform already ships:
              deterministic account setup, session-key activation,
              paymaster-aware gas, USDC tools, swaps, Aave actions, portfolio
              widgets, and UserOperation history.
            </p>
            <div className="new-cta-row">
              <button
                className="new-btn new-btn-mint"
                onClick={connectWallet}
                disabled={isConnecting}
              >
                {isConnecting ? "Connecting..." : "Try Wallet Copilot"}
              </button>
              <a className="new-btn new-btn-panel" href="#how">
                <ArrowRight size={16} /> See how it works
              </a>
            </div>
            <div className="new-chain-row" id="chains">
              {activeChains.map((chain) => (
                <span key={chain.chainId}>
                  <span className="new-chip-dot"></span>
                  {chain.name}
                </span>
              ))}
              {viewOnlyChains.slice(0, 3).map((chain) => (
                <span className="new-chip-muted" key={chain.chainId}>
                  {chain.name} view-only
                </span>
              ))}
            </div>
          </div>

          <div className="new-agent-shell">
            <div className="new-agent-top">
              <div className="new-window-dots">
                <span></span>
                <span></span>
                <span></span>
              </div>
              <div className="new-agent-status">
                <span></span> agent demo active
              </div>
              <div className="new-agent-meta">
                {getDefaultChainName()}
              </div>
            </div>
            <div className="new-agent-grid">
              <aside className="new-agent-sidebar">
                <div>
                  <div className="new-sidebar-label">Workspace</div>
                  <button
                    type="button"
                    className={`new-side-tab ui-side-tab-button ${
                      activeTab === "agent" ? "new-side-tab--active" : ""
                    }`}
                    onClick={() => setActiveTab("agent")}
                  >
                    <Activity size={15} /> Agent stream
                  </button>
                  <button
                    type="button"
                    className={`new-side-tab ui-side-tab-button ${
                      activeTab === "session" ? "new-side-tab--active" : ""
                    }`}
                    onClick={() => setActiveTab("session")}
                  >
                    <Key size={15} /> Session key
                  </button>
                  <button
                    type="button"
                    className={`new-side-tab ui-side-tab-button ${
                      activeTab === "account" ? "new-side-tab--active" : ""
                    }`}
                    onClick={() => setActiveTab("account")}
                  >
                    <Box size={15} /> Smart account
                  </button>
                </div>
              </aside>
              <section className="new-agent-main">
                <div className="new-metrics">
                  <div>
                    <strong>4337</strong>
                    <span>UserOps</span>
                  </div>
                  <div>
                    <strong>3</strong>
                    <span>Active chains</span>
                  </div>
                  <div>
                    <strong>USDC</strong>
                    <span>Gas token path</span>
                  </div>
                  <div>
                    <strong>Aave</strong>
                    <span>Widget enabled</span>
                  </div>
                </div>
                <div className="new-stream-head">
                  <span>
                    {activeTab === "agent"
                      ? "Execution Stream"
                      : activeTab === "session"
                      ? "Session Key Logs"
                      : "Smart Account Logs"}
                  </span>
                  <span>
                    <span className="new-live-dot"></span> live activity parser
                  </span>
                </div>
                <div className="new-chat-stack ui-chat-log-preview">
                  {logs.map((log) => (
                    <div
                      key={log.id}
                      className="new-chat-line new-chat-line--agent"
                    >
                      <span className="ui-log-label">LOG</span>
                      <p className="ui-log-copy">{log.text}</p>
                    </div>
                  ))}
                </div>
                <div className="new-terminal-hint">
                  Protected by session-key boundaries and the existing smart
                  account flow from HomeView.
                </div>
              </section>
            </div>
          </div>

          <div className="ui-centered-copy">
            <h3>Experience the Smart Wallet AI</h3>
            <p>
              Imagine having a personal financial assistant that can securely
              execute trades and transfers for you, day or night. Our smart
              wallet platform makes this a reality by letting you grant strict,
              temporary spending limits to an AI agent. You remain entirely in
              control of your funds, while the AI does the heavy lifting.
              <br />
              <br />
              The interactive demo below shows exactly how this feels. Go ahead
              and try it out—configure an agent, set a limit, and chat with it!
            </p>
          </div>

          <div className="new-agent-shell">
            <div className="new-agent-top">
              <div className="new-window-dots">
                <span></span>
                <span></span>
                <span></span>
              </div>
              <div className="new-agent-status">
                <span></span> agent demo execution
              </div>
              <div className="new-agent-meta">Interactive Demo</div>
            </div>
            <AgentDemoView />
          </div>
        </section>

        <section id="how" className="new-section">
          <div className="new-head new-head--center">
            <span className="new-section-kicker">Simple onboarding</span>
            <h2>Three things to set up. Then use the actual dashboard.</h2>
            <p>
              Connecting still drops you into the existing platform experience.
              The landing page only changes how the product is introduced.
            </p>
          </div>
          <div className="new-steps">
            <div className="new-step">
              <div className="new-num new-mono">01</div>
              <h3>Connect your wallet</h3>
              <p>
                Use the same connect flow already in AppContext. Your EOA
                remains the owner-side signer.
              </p>
            </div>
            <div className="new-step">
              <div className="new-num new-mono">02</div>
              <h3>Activate the Smart Vault</h3>
              <p>
                Fund the predicted smart account, deploy when needed, and
                install the session key validator module.
              </p>
            </div>
            <div className="new-step">
              <div className="new-num new-mono">03</div>
              <h3>Run UserOps</h3>
              <p>
                Swap, batch-send, mint test USDC, use paymaster gas, open the
                agent, and track every submitted UserOperation.
              </p>
            </div>
          </div>
        </section>

        <section className="new-section">
          <div className="new-head new-head--center">
            <span className="new-section-kicker">Capabilities</span>
            <h2>What this platform actually does</h2>
            <p>
              No generic enterprise copy. This is the account abstraction
              surface already wired into the app.
            </p>
          </div>
          <div className="new-cap-grid">
            {features.map((feature) => (
              <div className="new-cap" key={feature.title}>
                <h3>{feature.title}</h3>
                <p>{feature.body}</p>
                <div className="new-ex new-mono">{feature.example}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="new-section" id="upcoming">
          <div className="new-head new-head--center">
            <span className="new-section-kicker">Upcoming features</span>
            <h2>Bounded autonomy is just getting started.</h2>
            <p>
              These planned upgrades extend the same agent-centric wallet model:
              more reusable policies, more automation, and more chain coverage
              without loosening user control.
            </p>
          </div>
          <div className="new-upcoming-grid">
            {upcomingFeatures.map((feature) => (
              <div className="new-upcoming-card" key={feature.title}>
                <div className="new-upcoming-top">
                  <span className="new-upcoming-marker new-mono">
                    {feature.marker}
                  </span>
                  <span className="new-upcoming-status new-mono">Upcoming</span>
                </div>
                <h3>{feature.title}</h3>
                <p>{feature.body}</p>
                <div className="new-ex new-mono">{feature.status}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="new-section" id="security">
          <div className="new-head new-head--center">
            <span className="new-section-kicker">Security by design</span>
            <h2>You keep the keys. The platform handles the AA plumbing.</h2>
            <p>
              Security copy is grounded in the existing app flows: scoped
              modules, EntryPoint/UserOp submission, paymaster visibility, and
              tracked operation history.
            </p>
          </div>
          <div className="new-sec-grid">
            {guardrails.map(([mark, title, body]) => (
              <div className="new-sec-item" key={title}>
                <div className="new-sec-mark">{mark}</div>
                <div>
                  <h3>{title}</h3>
                  <p>{body}</p>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="new-section" id="architecture">
          <div className="new-head new-head--center">
            <span className="new-section-kicker">Infrastructure</span>
            <h2>The stack already under the dashboard</h2>
            <p>A compact map of the pieces users meet after they connect.</p>
          </div>
          <div className="new-arch-stack">
            <details open>
              <summary>
                <span>01</span> ERC-4337 Smart Account
              </summary>
              <p>
                Predicted and deployed smart accounts, owner metadata,
                EntryPoint deposits, balances, and module status are surfaced in
                HomeView.
              </p>
            </details>
            <details>
              <summary>
                <span>02</span> Bundler + UserOperation Tracker
              </summary>
              <p>
                The app builds, estimates, signs, sends, and tracks UserOps
                through the bundler utilities and History view.
              </p>
            </details>
            <details>
              <summary>
                <span>03</span> ERC-20 Paymaster
              </summary>
              <p>
                Paymaster screens expose deposits, token balances, and sponsored
                or token-paid gas paths for smart-account actions.
              </p>
            </details>
            <details>
              <summary>
                <span>04</span> Session Key Validator
              </summary>
              <p>
                The agent activation flow installs a session key validator so
                automation can be scoped without changing smart account
                ownership.
              </p>
            </details>
          </div>
        </section>

        <section className="new-section" id="faq">
          <div className="new-head new-head--center">
            <span className="new-section-kicker">FAQs</span>
            <h2>Questions people actually ask</h2>
          </div>
          <div className="new-faq-grid">
            <div className="new-faq-panel">
              {faqs.map(([question, answer], index) => (
                <details
                  open={index === 0}
                  className="new-details"
                  id={`faq-${index}`}
                  key={question}
                >
                  <summary className="new-summary">
                    {question} <span className="new-plus">+</span>
                  </summary>
                  <p>{answer}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="new-final-cta">
          <h2>
            Connect once. Build your Smart Vault. Run the agent demo for real.
          </h2>
          <p>
            The connected dashboard, modules, paymaster, history, mint, and
            unified agent views stay exactly where users expect them.
          </p>
          <div className="new-cta-row">
            <button
              className="new-btn new-btn-mint"
              onClick={connectWallet}
              disabled={isConnecting}
            >
              {isConnecting ? "Connecting..." : "Launch WalletCopilot"}
            </button>
            <a className="new-btn new-btn-panel" href="#agent-demo">
              Replay demo
            </a>
          </div>
        </section>

        <footer className="new-footer">
          <div className="new-brand">
            <span className="new-brand-mark" aria-hidden="true">
              <span></span>
              <span></span>
              <span></span>
            </span>
            <span className="new-word">
              wallet<span>copilot</span>
            </span>
          </div>
          <div>Non-custodial · Smart accounts · Paymaster-aware UserOps</div>
        </footer>
      </main>
    </div>
  );
}

// ─── Root Export ──────────────────────────────────────────────────────────────
export default function HomeView() {
  const { eoaAddress } = useAppContext();
  return eoaAddress ? <ConnectedDashboard /> : <LandingPage />;
}
