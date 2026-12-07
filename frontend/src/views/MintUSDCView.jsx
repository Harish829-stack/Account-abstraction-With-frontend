import React, { useState } from 'react';
import { ethers } from 'ethers';
import { useAppContext } from '../context/AppContext';
import { useToast } from '../context/ToastContext';
import { 
  Coins, 
  CheckCircle2, 
  RotateCcw, 
  ExternalLink, 
  Zap, 
  Layers, 
  ShieldCheck, 
  ArrowUpRight, 
  Sparkles, 
  Info,
  AlertCircle,
  Droplets
} from 'lucide-react';
import { GlassCard, IconTile, Chip } from '../components/glass';
import { getExplorerTxUrl } from '../config/chains';
import { getFriendlyErrorMessage } from '../utils/errors';

const MOCK_USDC_ABI = [
  "function mint(address to, uint256 amount) public",
  "function decimals() public view returns (uint8)"
];

export default function MintUSDCView() {
  const {
    signer,
    smartAccountAddress,
    chainId,
    env
  } = useAppContext();

  const [amount, setAmount] = useState('100');
  const [pending, setPending] = useState(false);
  const [txHash, setTxHash] = useState(null);

  const { success, error, info } = useToast();

  const usdcAddress = env.USDC_TOKEN || '';

  if (!smartAccountAddress) {
    return (
      <div className="w-full min-h-[calc(100vh-140px)] bg-[#07090e] text-gray-100 font-sans px-4 sm:px-6 lg:px-8 py-10 flex items-center justify-center">
        <div className="max-w-md w-full rounded-2xl bg-white/[0.02] backdrop-blur-xl border border-red-500/30 p-8 text-center space-y-4 shadow-[0_0_40px_rgba(239,68,68,0.1)]">
          <div className="w-12 h-12 rounded-xl bg-red-500/10 border border-red-500/30 flex items-center justify-center text-red-400 mx-auto">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-white tracking-tight">Smart Account Required</h3>
            <p className="text-xs text-gray-400 mt-1 leading-relaxed">
              You must set up or connect a Smart Account before accessing testnet faucet and yield facilities.
            </p>
          </div>
          <div className="pt-2">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono bg-white/5 border border-white/10 text-gray-400">
              ERC-4337 v0.7 · Non-Custodial Vault
            </span>
          </div>
        </div>
      </div>
    );
  }

  const handleMint = async () => {
    if (!amount || isNaN(amount) || parseFloat(amount) <= 0) {
      error('Please enter a valid amount');
      return;
    }
    
    if (parseFloat(amount) > 10000) {
      error('You can only mint up to 10,000 USDC at a time');
      return;
    }

    try {
      setPending(true);
      setTxHash(null);
      if (!usdcAddress) throw new Error("USDC token address is missing from chain config.");

      const usdcContract = new ethers.Contract(usdcAddress, MOCK_USDC_ABI, signer);
      const amountToMint = ethers.parseUnits(amount.toString(), 6);

      const tx = await usdcContract.mint(smartAccountAddress, amountToMint);
      info('Mint transaction submitted');
      
      const receipt = await tx.wait();
      
      setTxHash(receipt.hash);
      success(`Successfully minted ${amount} USDC`);
      setAmount('');
    } catch (err) {
      console.error("USDC mint failed:", err);
      error(getFriendlyErrorMessage(err, 'We could not mint USDC. Please check your wallet and try again.'));
    } finally {
      setPending(false);
    }
  };

  const resetForm = () => {
    setTxHash(null);
    setAmount('100');
  };

  if (txHash) {
    return (
      <div className="w-full min-h-[calc(100vh-140px)] bg-[#07090e] text-gray-100 font-sans px-4 sm:px-6 lg:px-8 py-10 flex items-center justify-center">
        <div className="max-w-lg w-full rounded-2xl bg-white/[0.02] backdrop-blur-xl border border-[#00f59b]/30 p-8 sm:p-10 text-center space-y-6 shadow-[0_0_50px_rgba(0,245,155,0.15)] relative overflow-hidden">
          <div className="absolute -top-12 -right-12 w-48 h-48 bg-[#00f59b]/10 rounded-full blur-3xl pointer-events-none" />
          
          <div className="w-16 h-16 rounded-2xl bg-[#00f59b]/10 border border-[#00f59b]/30 flex items-center justify-center text-[#00f59b] mx-auto shadow-[0_0_25px_rgba(0,245,155,0.25)]">
            <CheckCircle2 className="w-8 h-8 text-[#00f59b]" />
          </div>

          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-[11px] font-mono bg-emerald-500/10 border border-[#00f59b]/30 text-[#00f59b]">
              <Sparkles className="w-3 h-3" /> Faucet Execution Confirmed
            </div>
            <h2 className="text-2xl font-bold tracking-tight text-white">Mint Successful</h2>
            <p className="text-sm text-gray-400 max-w-sm mx-auto leading-relaxed">
              Testnet USDC has been successfully credited directly to your Smart Account vault.
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-black/50 border border-white/5 font-mono text-xs text-gray-400 flex items-center justify-between">
            <span className="text-gray-500">Destination:</span>
            <span className="text-gray-200 font-medium">{smartAccountAddress.slice(0, 10)}...{smartAccountAddress.slice(-8)}</span>
          </div>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
            <button 
              onClick={resetForm}
              className="w-full sm:w-auto px-5 py-3 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 hover:border-white/20 text-gray-300 hover:text-white font-mono text-xs font-semibold transition-all flex items-center justify-center gap-2"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Mint More</span>
            </button>
            
            <a
              href={getExplorerTxUrl(chainId, txHash)}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full sm:w-auto px-5 py-3 rounded-xl bg-[#00f59b] text-black hover:bg-[#1affab] hover:shadow-[0_0_25px_rgba(0,245,155,0.4)] font-mono text-xs font-bold transition-all flex items-center justify-center gap-2"
            >
              <span>View on Explorer</span>
              <ExternalLink className="w-4 h-4" />
            </a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="wc-page">

        {/* Header Breadcrumb & Status */}
        <div className="wc-page-head">
          <div className="wc-title-row">
            <IconTile icon={Droplets} />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="wc-h1">USDC Testnet Faucet & Yield</h1>
                <Chip tone="brand" mono>
                  ERC-7579 BATCH
                </Chip>
              </div>
              <p className="wc-sub mt-1">Testnet token minting & atomic batched UserOp liquidity routing</p>
            </div>
          </div>

          <div className="wc-pill">
            <span className="wc-dot wc-dot--pulse" aria-hidden="true"></span>
            <span className="wc-pill__key">Vault Target:</span>
            <span>
              {smartAccountAddress.slice(0, 6)}...{smartAccountAddress.slice(-4)}
            </span>
          </div>
        </div>

        <div className="wc-grid">
          {/* Left: explainer + destination */}
          <div className="wc-col-6 wc-stack">
            {/* Informational Hero Banner */}
            <GlassCard className="wc-hero-note">
              <IconTile icon={Zap} size="sm" />
              <div className="space-y-2">
                <h2 className="wc-h2">
                  <span>Instant Testnet Mock Assets & 1-Signature Execution</span>
                </h2>
                <p>
                  Mint synthetic testnet <span className="wc-em-brand">USDC</span> directly into your Smart Account to test gas sponsorship, AI copilot sessions, or execute an <strong>atomic batched UserOperation</strong> that approves and deposits into Aave with zero multi-transaction friction.
                </p>
              </div>
            </GlassCard>

            {/* Account Target Telemetry */}
            <GlassCard>
              <div className="wc-card-head">
                <div className="wc-card-head__title">
                  <IconTile icon={ShieldCheck} size="sm" />
                  <h2>Mint Destination (Smart Account)</h2>
                </div>
              </div>
              <div className="wc-readout">
                <span className="wc-mono text-[13px] wc-text break-all">
                  {smartAccountAddress}
                </span>
              </div>
            </GlassCard>
          </div>

          {/* ── CARD 1: Direct Mint Faucet ── */}
          <GlassCard className="wc-col-6 flex flex-col gap-5">
            <div className="wc-card-head !mb-0">
              <div className="wc-card-head__title">
                <IconTile icon={Coins} />
                <div>
                  <h2>Mint Mock USDC</h2>
                  <small className="wc-mono">Direct minting to smart account storage</small>
                </div>
              </div>
              <Chip mono>
                Max 10,000 / Tx
              </Chip>
            </div>

            {/* Amount Form Controls */}
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label htmlFor="mintAmount" className="wc-label uppercase tracking-wider">
                  Amount to Mint
                </label>
                <div className="flex items-center gap-1.5">
                  {['50', '100', '500', '1000'].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setAmount(preset)}
                      className={`wc-chip-btn ${
                        amount === preset
                          ? 'is-active'
                          : ''
                      }`}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div className="wc-input-wrap">
                <input
                  id="mintAmount"
                  type="number"
                  max="10000"
                  min="1"
                  placeholder="100"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="wc-input wc-input--lg"
                />
                <div className="wc-input-suffix">
                  <Chip tone="brand" mono>
                    USDC
                  </Chip>
                </div>
              </div>
              
              <div className="flex items-center gap-2 text-[12.5px] wc-muted">
                <Info className="w-4 h-4 shrink-0" />
                <span>Free mock ERC-20 tokens for sandbox simulation on connected testnet.</span>
              </div>
            </div>

            <button
              onClick={handleMint}
              disabled={pending || !amount}
              className="wc-btn wc-btn--block !min-h-[52px] mt-auto"
            >
              {pending ? (
                <>
                  <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
                  <span>Minting USDC to Smart Account...</span>
                </>
              ) : (
                <>
                  <Coins className="w-4 h-4" />
                  <span>Mint USDC to Smart Account</span>
                  <ArrowUpRight className="w-4 h-4 opacity-75" />
                </>
              )}
            </button>
          </GlassCard>
        </div>

        {/* Verification Protocol Badges */}
        <div className="wc-badge-row">
          <Chip tone="success">
            <CheckCircle2 />
            <span>ERC-7579 Multi-Call Batch</span>
          </Chip>
          <Chip tone="success">
            <Zap />
            <span>Gas Sponsorship Compatible</span>
          </Chip>
          <Chip tone="success">
            <ShieldCheck />
            <span>Non-Custodial Settlement</span>
          </Chip>
        </div>

    </div>
  );
}
