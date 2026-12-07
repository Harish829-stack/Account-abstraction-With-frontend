import React from 'react';
import { useAppContext } from '../context/AppContext';
import { shortenAddress } from '../utils/helpers';
import { getDefaultChainId, getSupportedChains } from '../config/chains';
import { useToast } from '../context/ToastContext';
import { Copy, Globe, ChevronDown } from 'lucide-react';

export default function Navbar() {
  const { eoaAddress, smartAccountAddress, chainId, switchNetwork } = useAppContext();
  const activeChains = getSupportedChains();
  const defaultChainId = getDefaultChainId();
  const toast = useToast();

  if (!eoaAddress) return null;

  const copyToClipboard = (text, notificationMsg) => {
    navigator.clipboard.writeText(text).then(() => {
      toast.info(notificationMsg);
    });
  };

  return (
    <header className="wc-topbar" aria-label="Account">
      {/* Smart Account pill: same copy-to-clipboard handler as before */}
      {smartAccountAddress && (
        <button
          type="button"
          className="wc-pill wc-pill--action"
          onClick={() => copyToClipboard(smartAccountAddress, 'Smart Account Copied!')}
        >
          <span className="wc-dot wc-dot--pulse" aria-hidden="true"></span>
          <span>SMART ACCOUNT: {shortenAddress(smartAccountAddress)}</span>
          <Copy aria-hidden="true" />
        </button>
      )}

      {/* Chain Selector Pill: same value and onChange as before */}
      <label className="wc-pill wc-pill--select">
        <Globe aria-hidden="true" />
        <select
          value={chainId ? chainId.toString() : String(defaultChainId)}
          onChange={(e) => switchNetwork(Number(e.target.value))}
        >
          {activeChains.map((chain) => (
            <option key={chain.chainId} value={chain.chainId}>{chain.name.toUpperCase()}</option>
          ))}
          <option value="coming_soon" disabled>MORE NETWORKS SOON...</option>
        </select>
        <ChevronDown aria-hidden="true" />
      </label>

      {/* Connected EOA Signer */}
      <span className="wc-pill">
        <span className="wc-pill__key">EOA:</span>
        <span>{shortenAddress(eoaAddress)}</span>
      </span>

      {/* Disconnect now lives in the sidebar footer (Sidebar.jsx), same handler. */}
    </header>
  );
}
