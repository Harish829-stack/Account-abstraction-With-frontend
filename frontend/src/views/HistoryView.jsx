import React, { useState, useEffect } from 'react';
import { useAppContext } from '../context/AppContext';
import { useToast } from '../context/ToastContext';
import { getExplorerTxUrl } from '../config/chains';
import { Activity, Clock, History, Copy, RefreshCw, ExternalLink } from 'lucide-react';
import { GlassCard, IconTile, Chip } from '../components/glass';

export default function HistoryView() {
  const { smartAccountAddress, chainId, recentOps, loadingOps, fetchRecentOps } = useAppContext();
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const interval = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(interval);
  }, []);

  const timeAgo = (ms) => {
    if (!ms) return '';
    const diff = now - ms;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    if (days > 0) return `${days}d ago`;
    if (hours > 0) return `${hours}h ago`;
    if (minutes > 0) return `${minutes}m ago`;
    if (Math.floor(diff / 1000) > 10) return `${Math.floor(diff / 1000)}s ago`;
    return 'Just now';
  };

  const displayOps = [
    ...recentOps
  ].slice(0, 10);

  return (
    <div className="wc-page">

      <div className="wc-page-head">
        <div className="wc-title-row">
          <IconTile icon={History} />
          <h2 className="wc-h1 m-0">UserOp History</h2>
        </div>
        <Chip mono>Recent Activity</Chip>
      </div>

      {!smartAccountAddress ? (
        <GlassCard panel className="text-center p-8 w-full">
          <p className="wc-alert wc-alert--danger inline-flex">
            Please connect or deploy a Smart Account to view its UserOp History.
          </p>
        </GlassCard>
      ) : (
        <GlassCard panel className="w-full p-6">
          <div className="wc-card-head">
            <div className="wc-card-head__title">
              <IconTile icon={Activity} size="sm" />
              <h2>Recent Transactions</h2>
            </div>
            <button className="wc-btn wc-btn--secondary wc-btn--sm" onClick={() => fetchRecentOps()} disabled={loadingOps}>
              <RefreshCw className={loadingOps ? 'animate-spin' : ''} />
              {loadingOps ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>

          {loadingOps && displayOps.length === 0 ? (
            <div className="flex flex-col gap-3" role="status">
              <div className="wc-skeleton h-[72px]" aria-hidden="true" />
              <div className="wc-skeleton h-[72px]" aria-hidden="true" />
              <div className="text-sm wc-muted">Loading recent operations...</div>
            </div>
          ) : displayOps.length === 0 ? (
            <div className="text-sm wc-muted">No recent UserOperations found for this Smart Account.</div>
          ) : (
            <div className="flex flex-col gap-3">
              {displayOps.map((op, idx) => (
                <div key={idx} className="wc-op-row">
                  <div className="flex flex-col min-w-0 gap-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                       <span className="text-[14px] font-semibold wc-text">{op.label || 'On-Chain Transaction'}</span>
                       {op.timestamp && <span className="text-[12px] wc-muted">{timeAgo(op.timestamp)}</span>}
                    </div>
                    <div className="wc-hash w-fit">
                      <span className="truncate max-w-[200px] sm:max-w-[320px]" title={op.txHash || op.userOpHash}>
                        {op.txHash || op.userOpHash}
                      </span>
                      <button
                        onClick={() => {
                          navigator.clipboard.writeText(op.txHash || op.userOpHash);
                          toast.success(`${op.txHash ? 'Transaction' : 'UserOp'} Hash copied!`);
                        }}
                        className="wc-copy-btn"
                        title="Copy Hash"
                      >
                        <Copy size={14} />
                      </button>
                    </div>
                    {op.details && (
                      <p className="m-0 text-[12.5px] wc-muted max-w-[520px]">
                        {op.details}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-3 whitespace-nowrap">

                    {op.status === 'Success' && (
                      <Chip tone="success" dot>Success</Chip>
                    )}
                    {op.status === 'Reverted' && (
                      <Chip tone="danger" dot>Reverted</Chip>
                    )}
                    {op.status === 'Pending' && (
                      <Chip tone="warning" dot pulse>Pending</Chip>
                    )}
                    {op.status === 'Dropped' && (
                      <Chip dot>Dropped</Chip>
                    )}

                    <div className="flex items-center gap-2">
                      {op.txHash ? (
                        <a
                          href={getExplorerTxUrl(chainId, op.txHash)}
                          target="_blank"
                          rel="noreferrer"
                          className="wc-btn wc-btn--secondary wc-btn--sm"
                        >
                          Explorer
                          <ExternalLink aria-hidden="true" />
                        </a>
                      ) : (
                        <span className="wc-btn wc-btn--secondary wc-btn--sm opacity-50 cursor-not-allowed" aria-disabled="true">Explorer</span>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </GlassCard>
      )}
    </div>
  );
}
