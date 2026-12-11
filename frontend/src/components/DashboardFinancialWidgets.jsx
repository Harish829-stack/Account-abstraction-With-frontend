import React, { useState, useEffect, useCallback } from 'react';
import { ethers } from 'ethers';
import { useAppContext } from '../context/AppContext';
import { useToast } from '../context/ToastContext';
import { buildAndSendAccountOp, encodeERC7579Batch } from '../utils/helpers';
import { getDefaultChainId, getDefaultChainName } from '../config/chains';
import { getFriendlyErrorMessage } from '../utils/errors';
import { ActionTag } from '../constants/actionTags';
import { Coins, Link, Landmark, RefreshCw } from 'lucide-react';
import GlassCard from './glass/GlassCard';
import IconTile from './glass/IconTile';
import Chip from './glass/Chip';

const fmt = (n, dec = 2) => Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const fmtUsd = (n) => '$' + fmt(n, 2);
const truncAddr = (a) => a ? `${a.slice(0, 6)}...${a.slice(-4)}` : '';

// Token colours (CSS variables); applied through style, never as SVG presentation attributes.
const CHART_COLORS = ['var(--brand-amber)', 'var(--brand-deep)'];

// Fixed slots: the portfolio card always renders exactly these rows,
// whether or not the API has responded.
const PORTFOLIO_SLOTS = [
  { symbol: 'ETH', isEth: true },
  { symbol: 'USDC', isEth: false },
];
const PRICE_TILE_COUNT = 4;

const getAssetValue = (asset) => Number(asset?.valueUsd || 0);
const getPortfolioAssets = (portfolio) => (portfolio?.assets || [])
  .filter((asset) => !asset.tokenAddress || String(asset.symbol || '').toUpperCase().includes('USDC'))
  .map((asset) => ({ ...asset, isEth: !asset.tokenAddress, valueUsd: getAssetValue(asset) }));

const buildDonutSegments = (assets) => {
  const total = assets.reduce((sum, asset) => sum + asset.valueUsd, 0);
  let offset = 0;
  return assets.map((asset, index) => {
    const percentage = total ? (asset.valueUsd / total) * 100 : 0;
    const segment = { ...asset, percentage, offset, color: CHART_COLORS[index % CHART_COLORS.length] };
    offset += percentage;
    return segment;
  });
};

const buildSparklinePoints = (values, width = 300, height = 100) => {
  if (!values.length) return '';
  const min = Math.min(...values);
  const range = Math.max(...values) - min || 1;
  return values.map((value, index) => {
    const x = values.length === 1 ? width / 2 : (index / (values.length - 1)) * width;
    const y = height - 12 - ((value - min) / range) * (height - 24);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
};

function DonutChart({ segments, totalValue, ethEquivalent }) {
  const circumference = 2 * Math.PI * 62;
  return (
    <div className="wc-donut relative w-44 h-44 flex-shrink-0 flex items-center justify-center">
      <svg className="w-full h-full -rotate-90" viewBox="0 0 160 160" role="img" aria-label="Portfolio allocation chart">
        <circle cx="80" cy="80" r="62" fill="none" style={{ stroke: 'var(--brand-tint)' }} strokeWidth="18" />
        {segments.map((segment) => (
          <circle key={segment.symbol} cx="80" cy="80" r="62" fill="none" style={{ stroke: segment.color }} strokeWidth="18" strokeDasharray={`${(segment.percentage / 100) * circumference} ${circumference}`} strokeDashoffset={-(segment.offset / 100) * circumference} />
        ))}
      </svg>
      <div className="wc-donut__hole absolute flex flex-col items-center justify-center text-center pointer-events-none">
        <span className="max-w-full text-[16px] font-bold tabular-nums wc-text leading-none whitespace-nowrap tracking-normal">{fmtUsd(totalValue)}</span>
        <span className="text-[11px] tabular-nums wc-muted mt-1 whitespace-nowrap">≈ {fmt(ethEquivalent, 4)} ETH</span>
        <span className="text-[11px] wc-muted mt-0.5 whitespace-nowrap">Smart Vault TVL</span>
      </div>
    </div>
  );
}

function Sparkline({ values }) {
  const points = buildSparklinePoints(values);
  const areaPoints = points ? `0,100 ${points} 300,100` : '';
  return (
    <div className="relative w-full h-24 mt-2">
      <div className="absolute inset-0 flex flex-col justify-between pointer-events-none"><div className="wc-divider" /><div className="wc-divider" /><div className="wc-divider" /></div>
      <svg className="wc-sparkline w-full h-full overflow-visible" preserveAspectRatio="none" viewBox="0 0 300 100" role="img" aria-label="Current Chainlink feed snapshot">
        <defs>
          <linearGradient id="chainlinkFeedGradient" x1="0%" x2="0%" y1="0%" y2="100%"><stop offset="0%" style={{ stopColor: 'var(--brand-soft)', stopOpacity: 0.35 }} /><stop offset="100%" style={{ stopColor: 'var(--brand-soft)', stopOpacity: 0 }} /></linearGradient>
          <linearGradient id="chainlinkFeedStroke" x1="0%" x2="100%" y1="0%" y2="0%"><stop offset="0%" style={{ stopColor: 'var(--brand-deep)' }} /><stop offset="50%" style={{ stopColor: 'var(--brand)' }} /><stop offset="100%" style={{ stopColor: 'var(--brand-amber)' }} /></linearGradient>
        </defs>
        {areaPoints && <polygon points={areaPoints} fill="url(#chainlinkFeedGradient)" />}
        {points && <polyline points={points} fill="none" stroke="url(#chainlinkFeedStroke)" strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" vectorEffect="non-scaling-stroke" />}
      </svg>
    </div>
  );
}

function AavePricePulse() {
  return (
    <div className="absolute right-4 top-20 w-32 h-24 opacity-30 pointer-events-none select-none overflow-hidden" aria-hidden="true">
      <svg className="absolute inset-0 w-full h-full" viewBox="0 0 150 120" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id="aavePulseLine" x1="0" y1="90" x2="125" y2="20" gradientUnits="userSpaceOnUse">
            <stop style={{ stopColor: 'var(--brand-deep)' }} />
            <stop offset="0.5" style={{ stopColor: 'var(--brand)' }} />
            <stop offset="1" style={{ stopColor: 'var(--brand-amber)' }} />
          </linearGradient>
        </defs>
        <ellipse cx="82" cy="92" rx="48" ry="12" style={{ fill: 'var(--brand-tint)' }} />
        <path d="M2 82L34 50L62 70L116 24" stroke="url(#aavePulseLine)" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M109 18L133 9L126 35Z" style={{ fill: 'var(--brand-amber)' }} />
      </svg>
    </div>
  );
}

function RefreshIcon({ spinning = false }) {
  return <RefreshCw aria-hidden="true" className={`w-4 h-4 flex-shrink-0 ${spinning ? 'animate-spin' : ''}`} />;
}

export function SmartVaultPortfolioWidget() {
  const { smartAccountAddress, chainId, sharedDataCache, refreshFinancialPortfolio } = useAppContext();
  const resolvedChainId = Number(chainId) || getDefaultChainId();
  const portfolioKey = smartAccountAddress && resolvedChainId ? `${resolvedChainId}:${smartAccountAddress.toLowerCase()}` : null;
  const portfolioEntry = portfolioKey ? sharedDataCache.portfolio?.[portfolioKey] : null;
  const portfolio = portfolioEntry?.data || null;
  const isLoadingPortfolio = Boolean(portfolioEntry?.loading);

  const loadPortfolio = useCallback(async ({ force = false } = {}) => {
    if (!smartAccountAddress) return;
    try {
      await refreshFinancialPortfolio({ force });
    } catch {
      // Full error is logged by the shared loader; keep the card on its last good value.
    }
  }, [smartAccountAddress, refreshFinancialPortfolio]);

  useEffect(() => {
    if (smartAccountAddress && !portfolioEntry?.data && !portfolioEntry?.loading) loadPortfolio();
  }, [smartAccountAddress, loadPortfolio, portfolioEntry?.data, portfolioEntry?.loading]);

  // Always exactly two rows (ETH, USDC). Missing data falls back to zeros.
  const loadedAssets = getPortfolioAssets(portfolio);
  const assets = PORTFOLIO_SLOTS.map((slot) => (
    loadedAssets.find((a) => a.isEth === slot.isEth) ||
    { symbol: slot.symbol, isEth: slot.isEth, balanceFormatted: 0, valueUsd: 0, priceUsd: 0, tokenAddress: slot.isEth ? '' : 'placeholder' }
  ));
  const totalValue = assets.reduce((sum, asset) => sum + asset.valueUsd, 0);
  const ethAsset = assets.find((asset) => asset.isEth);
  const ethEquivalent = ethAsset?.priceUsd > 0 ? totalValue / Number(ethAsset.priceUsd) : 0;
  const segments = buildDonutSegments(assets);

  return (
    <GlassCard tilt className="wc-col-4 flex flex-col gap-4 h-full">
      <div className="wc-card-head !mb-0">
        <div className="wc-card-head__title">
          <IconTile icon={Coins} />
          <div className="min-w-0"><h3 className="truncate">Smart Vault Portfolio</h3><small className="wc-mono truncate">{smartAccountAddress ? truncAddr(smartAccountAddress) : 'Not connected'}</small></div>
        </div>
        <Chip tone="success">USDC + ETH</Chip>
      </div>

      {/* Always rendered: same structure in loading, empty and loaded states */}
      <div className="flex flex-col gap-3">
        <div className="flex justify-center py-1"><DonutChart segments={segments} totalValue={totalValue} ethEquivalent={ethEquivalent} /></div>
        <div className="flex flex-col min-w-0">
          <div className="wc-row">
            <span className="text-[12.5px] font-medium">Portfolio contribution</span>
            <span className="text-[13px] font-semibold wc-text tabular-nums">ETH + USDC · {fmtUsd(totalValue)}</span>
          </div>
          {assets.map((asset, index) => {
            const color = CHART_COLORS[index % CHART_COLORS.length];
            const pct = totalValue ? (asset.valueUsd / totalValue) * 100 : 0;
            return (
              <div key={`${asset.symbol}-${asset.isEth ? 'native' : 'erc20'}`} className="wc-row">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="w-2.5 h-2.5 flex-shrink-0 rounded-full" style={{ background: color }} aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold wc-text leading-tight truncate">{asset.symbol} <span className="font-normal wc-muted">· {fmtUsd(asset.valueUsd)} USD value</span></p>
                    <p className="text-[11px] wc-mono tabular-nums wc-muted truncate">{fmt(asset.balanceFormatted, asset.isEth ? 5 : 2)} {asset.symbol}</p>
                  </div>
                </div>
                <span className="text-[13px] tabular-nums font-bold wc-text">{fmt(pct, 1)}%</span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="mt-auto flex flex-col gap-2">
        <span className="text-[11px] wc-brand-ink truncate">{isLoadingPortfolio ? 'Updating…' : 'Live smart vault balance'}</span>
        <button onClick={() => loadPortfolio({ force: true })} disabled={isLoadingPortfolio} className="wc-btn wc-btn--secondary wc-btn--block">
          <RefreshIcon spinning={isLoadingPortfolio} /><span>Refresh Portfolio</span>
        </button>
      </div>
    </GlassCard>
  );
}


export function ChainlinkPricesWidget() {
  const { chainId, sharedDataCache, refreshMarketPrices } = useAppContext();
  const resolvedChainId = Number(chainId) || getDefaultChainId();
  const pricesKey = String(resolvedChainId);
  const pricesEntry = sharedDataCache.prices?.[pricesKey];
  const prices = pricesEntry?.data || null;
  const isLoadingPrices = Boolean(pricesEntry?.loading);

  const loadPrices = useCallback(async ({ force = false } = {}) => {
    try {
      await refreshMarketPrices({ force });
    } catch {
      // Full error is logged by the shared loader; keep the card on its last good value.
    }
  }, [refreshMarketPrices]);

  useEffect(() => {
    if (!pricesEntry?.data && !pricesEntry?.loading) loadPrices();
  }, [loadPrices, pricesEntry?.data, pricesEntry?.loading]);

  const priceEntries = Object.entries(prices || {}).filter(([, data]) => Number.isFinite(Number(data?.priceUsd)));
  const primaryEntry = priceEntries.find(([symbol]) => symbol.includes('ETH')) || priceEntries[0];
  const graphValues = priceEntries.map(([, data]) => Number(data.priceUsd));
  // Always exactly PRICE_TILE_COUNT tiles; missing feeds render as placeholders.
  const tiles = Array.from({ length: PRICE_TILE_COUNT }, (_, i) => priceEntries[i] || null);

  const footerText = isLoadingPrices
    ? 'Updating…'
    : priceEntries.length ? 'Chainlink decentralized feeds' : 'Price feeds unavailable';

  return (
    <GlassCard tilt className="wc-col-4 flex flex-col gap-4 h-full">
      <div className="wc-card-head !mb-0">
        <div className="wc-card-head__title">
          <IconTile icon={Link} />
          <div className="min-w-0"><h3 className="truncate">Chainlink Prices</h3><small className="truncate">Decentralized feed snapshot</small></div>
        </div>
        <Chip tone="success" dot pulse>LIVE</Chip>
      </div>

      {/* Always rendered: 4 fixed tiles + fixed-height chart block */}
      <div className="grid grid-cols-2 gap-2.5">
        {tiles.map((entry, i) => {
          const [symbol, data] = entry || [];
          return (
            <div key={symbol || `empty-${i}`} className="wc-tile !p-3 min-w-0">
              <div className="flex items-center justify-between mb-1 gap-1">
                <span className="text-[11px] wc-muted font-medium flex items-center gap-1.5 truncate min-w-0">
                  <span className={`wc-dot flex-shrink-0 ${!data ? 'wc-dot--muted' : data.isStale ? 'wc-dot--danger' : ''}`} aria-hidden="true" />
                  <span className="truncate">{symbol ? `${symbol.replace('_USD', '')} / USD` : '— / USD'}</span>
                </span>
                <span className={`text-[10.5px] font-semibold flex-shrink-0 ${!data ? 'wc-faint' : data.isStale ? 'text-[color:var(--danger-ink)]' : 'text-[color:var(--success-ink)]'}`}>
                  {!data ? '—' : data.isStale ? 'Stale' : 'Live'}
                </span>
              </div>
              <p className="text-[19px] font-bold tabular-nums wc-text truncate">{data ? fmtUsd(data.priceUsd) : '—'}</p>
            </div>
          );
        })}
      </div>

      <div>
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold wc-text">Live feed view</h3>
            <p className="text-[11px] wc-muted mt-0.5 truncate">One point per returned Chainlink feed</p>
          </div>
          <span className="text-[15px] font-bold wc-text tabular-nums whitespace-nowrap">{primaryEntry ? fmtUsd(primaryEntry[1].priceUsd) : '—'}</span>
        </div>
        <Sparkline values={graphValues} />
      </div>

      <div className="mt-auto flex flex-col gap-2">
        <span className="text-[11px] wc-muted truncate">{footerText}</span>
        <button onClick={() => loadPrices({ force: true })} disabled={isLoadingPrices} className="wc-btn wc-btn--secondary wc-btn--block">
          <RefreshIcon spinning={isLoadingPrices} /><span>Refresh Prices</span>
        </button>
      </div>
    </GlassCard>
  );
}


export function AaveV3Widget() {
  const { smartAccountAddress, chainId, env, provider, signer, sharedDataCache, refreshAaveData, trackOp } = useAppContext();
  const { error } = useToast();
  const resolvedChainId = Number(chainId) || getDefaultChainId();
  const usdcAddress = env?.USDC_TOKEN || '';
  const aaveKey = smartAccountAddress && resolvedChainId ? `${resolvedChainId}:${smartAccountAddress.toLowerCase()}` : null;
  const aaveEntry = aaveKey ? sharedDataCache.aave?.[aaveKey] : null;
  const aaveMarket = aaveEntry?.data?.market || null;
  const aavePoolAddress = aaveMarket?.poolAddress || env?.AAVE_POOL || '';
  const aaveError = aaveEntry?.error || null;
  const aaveEarnings = aaveEntry?.data?.position?.earnings || '0';
  const aavePrincipal = aaveEntry?.data?.position?.principal || '0';
  const aaveTotalBalance = aaveEntry?.data?.position?.totalBalance || '0';
  const isLoadingAave = Boolean(aaveEntry?.loading);

  const [depositAmount, setDepositAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [isOpPending, setIsOpPending] = useState(false);

  const loadAave = useCallback(async ({ force = false } = {}) => {
    try {
      await refreshAaveData({ force });
    } catch (e) {
      console.error("Aave market load failed:", e);
    }
  }, [refreshAaveData]);

  useEffect(() => {
    if (smartAccountAddress && !aaveEntry?.data && !aaveEntry?.loading) loadAave();
  }, [smartAccountAddress, loadAave, aaveEntry?.data, aaveEntry?.loading]);

  const handleAaveDepositOp = async () => {
    if (!depositAmount || isNaN(depositAmount) || parseFloat(depositAmount) <= 0) {
      error('Please enter a valid amount');
      return;
    }
    if (!usdcAddress || !aavePoolAddress) {
      error('USDC or Aave pool address is missing from chain config.');
      return;
    }
    try {
      setIsOpPending(true);
      const amountToDeposit = ethers.parseUnits(depositAmount.toString(), 6);
      const mockToken = new ethers.Contract(usdcAddress, ['function approve(address spender, uint256 amount) external returns (bool)'], signer);
      const pool = new ethers.Contract(aavePoolAddress, ['function deposit(uint256 _amount) external'], signer);
      const approveData = mockToken.interface.encodeFunctionData('approve', [aavePoolAddress, amountToDeposit]);
      const depositData = pool.interface.encodeFunctionData('deposit', [amountToDeposit]);
      const callData = encodeERC7579Batch(
        [usdcAddress, aavePoolAddress],
        [0n, 0n],
        [approveData, depositData]
      );
      const opHash = await buildAndSendAccountOp(signer, provider, smartAccountAddress, callData, env?.ENTRY_POINT, env?.K1_VALIDATOR, chainId);
      trackOp(opHash, "Aave Deposit", { tags: [ActionTag.AAVE_SUPPLY] });
      setDepositAmount('');
    } catch (err) {
      console.error("Dashboard Aave deposit failed:", err);
      error(getFriendlyErrorMessage(err, 'We could not submit the Aave deposit. Please check your USDC balance and try again.'));
    } finally {
      setIsOpPending(false);
    }
  };

  const handleAaveWithdrawClaimOp = async () => {
    if (!withdrawAmount || isNaN(withdrawAmount) || parseFloat(withdrawAmount) <= 0) {
      error('Please enter a valid amount');
      return;
    }
    if (!aavePoolAddress) {
      error('Aave pool address is missing from chain config.');
      return;
    }
    try {
      setIsOpPending(true);
      const amountToWithdraw = ethers.parseUnits(withdrawAmount.toString(), 6);
      const pool = new ethers.Contract(aavePoolAddress, ['function withdraw(uint256 _amount) external', 'function claimReward() external'], signer);
      const withdrawData = pool.interface.encodeFunctionData('withdraw', [amountToWithdraw]);
      const claimData = pool.interface.encodeFunctionData('claimReward', []);
      const callData = encodeERC7579Batch(
        [aavePoolAddress, aavePoolAddress],
        [0n, 0n],
        [claimData, withdrawData]
      );
      const opHash = await buildAndSendAccountOp(signer, provider, smartAccountAddress, callData, env?.ENTRY_POINT, env?.K1_VALIDATOR, chainId);
      trackOp(opHash, "Aave Claim & Withdraw", { tags: [ActionTag.AAVE_WITHDRAW] });
      setWithdrawAmount('');
    } catch (err) {
      console.error("Dashboard Aave withdraw failed:", err);
      error(getFriendlyErrorMessage(err, 'We could not submit the Aave withdrawal. Please check your position and try again.'));
    } finally {
      setIsOpPending(false);
    }
  };

  const supplyApy = Number(aaveMarket?.supplyApyPercentage || 0);
  const availableLiquidity = Number(aaveMarket?.availableLiquidity || 0);
  const supplyCap = Number(aaveMarket?.supplyCap || 0);
  const liquidityPercent = supplyCap > 0 ? Math.min((availableLiquidity / supplyCap) * 100, 100) : 0;
  const principal = Number(aavePrincipal || 0);
  const earnings = Number(aaveEarnings || 0);
  const totalBalance = Number(aaveTotalBalance || 0);
  const principalPercent = totalBalance > 0 ? (principal / totalBalance) * 100 : 100;

  return (
    <GlassCard tilt className="wc-col-4 relative overflow-hidden flex flex-col gap-3 h-full">
      <AavePricePulse />
      <div className="wc-card-head !mb-0">
        <div className="wc-card-head__title">
          <IconTile icon={Landmark} />
          <div className="min-w-0"><h3 className="truncate">Aave V3 Yield Pool</h3><small className="truncate">USDC · {getDefaultChainName()}</small></div>
        </div>
        <Chip tone="success" dot pulse>ACTIVE</Chip>
      </div>

      {/* Reserved error slot: always occupies the same height; text is clamped, full text in tooltip */}
      <div className="h-10 flex items-center flex-shrink-0">
        <div
          title={aaveError || ''}
          role={aaveError ? 'alert' : undefined}
          className={`w-full text-xs line-clamp-2 transition-opacity ${aaveError ? 'wc-alert wc-alert--danger !py-1.5 !px-3 opacity-100' : 'opacity-0'}`}
        >
          {aaveError || '\u00A0'}
        </div>
      </div>

      <div className="grid grid-cols-[auto_1fr] gap-4 items-center">
        <div className="wc-ring relative w-24 h-24 flex items-center justify-center">
          <svg className="w-full h-full -rotate-90" viewBox="0 0 100 100" aria-hidden="true">
            <defs><linearGradient id="aaveApyRing" x1="0" y1="0" x2="1" y2="1"><stop offset="0" style={{ stopColor: 'var(--brand-deep)' }} /><stop offset="1" style={{ stopColor: 'var(--brand-amber)' }} /></linearGradient></defs>
            <circle cx="50" cy="50" r="38" fill="none" style={{ stroke: 'var(--brand-tint)' }} strokeWidth="10" />
            <circle cx="50" cy="50" r="38" fill="none" stroke="url(#aaveApyRing)" strokeWidth="10" strokeDasharray={`${Math.min(supplyApy, 100) * 2.387} 238.7`} strokeLinecap="round" />
          </svg>
          <span className="absolute text-[15px] font-bold tabular-nums wc-text whitespace-nowrap">{aaveMarket ? `${fmt(supplyApy, 2)}%` : '--'}</span>
        </div>
        <div className="min-w-0">
          <p className="text-[11px] uppercase tracking-wider wc-muted font-semibold truncate">Current supply APY</p>
          <p className="wc-amount--xl h-10 leading-10 tabular-nums truncate">{aaveMarket ? `${fmt(supplyApy, 4)}%` : isLoadingAave ? 'Loading' : 'N/A'}</p>
          <p className="text-[11px] wc-muted truncate">Live Aave market data</p>
        </div>
      </div>

      <div className="flex flex-col text-[13px]">
        <div className="wc-row !border-0 !pb-1"><span className="whitespace-nowrap">Available liquidity</span><span className="tabular-nums font-semibold wc-text truncate">{aaveMarket ? `${fmt(availableLiquidity, 0)} USDC` : '—'}</span></div>
        <div className="wc-progress wc-progress--thin"><span style={{ width: `${liquidityPercent}%` }} /></div>
        <div className="wc-row !border-0 !pb-1 mt-1"><span className="whitespace-nowrap">Total position</span><span className="tabular-nums font-bold wc-text truncate">{fmt(totalBalance, 6)} USDC</span></div>
        <div className="wc-progress flex"><span style={{ width: `${principalPercent}%` }} /><span className="wc-progress__fill--alt" style={{ width: `${100 - principalPercent}%` }} /></div>
        <div className="wc-row mt-1"><span className="whitespace-nowrap">Principal / earnings</span><span className="wc-mono tabular-nums text-[12px] font-semibold wc-text truncate">{fmt(principal, 6)} / +{fmt(earnings, 6)}</span></div>
      </div>

      <div className="flex flex-col gap-2 mt-auto">
        <div className="flex gap-2"><input type="number" placeholder="Deposit amount" className="wc-input" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} disabled={isOpPending || !aaveMarket} /><button onClick={handleAaveDepositOp} disabled={isOpPending || !aaveMarket} className="wc-btn w-28 flex-shrink-0">Deposit</button></div>
        <div className="flex gap-2"><input type="number" placeholder="Withdraw amount" className="wc-input" value={withdrawAmount} onChange={(e) => setWithdrawAmount(e.target.value)} disabled={isOpPending || !aaveMarket} /><button onClick={handleAaveWithdrawClaimOp} disabled={isOpPending || !aaveMarket} className="wc-btn wc-btn--secondary w-28 flex-shrink-0">Withdraw</button></div>
      </div>
      <button onClick={() => loadAave({ force: true })} disabled={isLoadingAave} className="wc-btn wc-btn--secondary wc-btn--block"><RefreshIcon spinning={isLoadingAave} /><span>Refresh Aave Market</span></button>
    </GlassCard>
  );
}

/*
  Parent grid (where the three cards are mounted) - make sure cards stretch evenly:

  <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-stretch">
    <SmartVaultPortfolioWidget />
    <ChainlinkPricesWidget />
    <AaveV3Widget />
  </div>
*/
