import { lazy, Suspense, useState } from 'react';
import { useAppContext } from './context/AppContext';
import Navbar from './components/Navbar';
import Sidebar from './components/Sidebar';
import UsernameModal from './components/UsernameModal';
import HomeView from './views/HomeView';
import { AlertTriangle } from 'lucide-react';
import { getDefaultChainId, getDefaultChainName, getSupportedChainIds } from './config/chains';

const ModulesView = lazy(() => import('./views/ModulesView'));
const SendOpView = lazy(() => import('./views/SendOpView'));
const PaymasterView = lazy(() => import('./views/PaymasterView'));
const HistoryView = lazy(() => import('./views/HistoryView'));
const BatchSendView = lazy(() => import('./views/BatchSendView'));
const AdminView = lazy(() => import('./views/AdminView'));
const UnifiedAgentView = lazy(() => import('./views/UnifiedAgentView'));
const MintUSDCView = lazy(() => import('./views/MintUSDCView'));

function App() {
  const { currentView, eoaAddress, chainId, switchNetwork, isTxLoading, txLoadingMessage, username, profileLoaded } = useAppContext();
  const [usernameDeferred, setUsernameDeferred] = useState(false);
  const isConnected = !!eoaAddress;
  
  const SUPPORTED_CHAINS = getSupportedChainIds();
  const defaultChainId = getDefaultChainId();
  const isNetworkMismatch = isConnected && chainId && !SUPPORTED_CHAINS.includes(Number(chainId));

  const renderCurrentView = () => {
    if (!isConnected) return <HomeView />;
    if (isNetworkMismatch) {
      return (
        <section className="wallet-card network-blocked-state" role="alert">
          <AlertTriangle size={28} aria-hidden="true" />
          <h2>Switch networks to continue</h2>
          <p>This platform is available on {getDefaultChainName()} only. Transactions and account data are paused on other networks.</p>
          <button className="btn btn-primary" type="button" onClick={() => switchNetwork(defaultChainId)}>
            Switch to {getDefaultChainName()}
          </button>
        </section>
      );
    }

    switch (currentView) {
      case "modules":
        return <ModulesView />;
      case "send":
        return <SendOpView />;
      case "batch-send":
        return <BatchSendView />;
      case "paymaster":
        return <PaymasterView />;
      case "history":
        return <HistoryView />;
      case "admin":
        return <AdminView />;
      case "chatbot":
        return <UnifiedAgentView />;
      case "mint-usdc":
        return <MintUSDCView />;
      case "home":
      default:
        return <HomeView />;
    }
  };

  const renderGlobalLoader = () => {
    if (!isTxLoading) return null;
    return (
      <div className="wc-overlay" style={{
        position: 'fixed', inset: 0, zIndex: 9999,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1rem'
      }}>
        <div className="wc-dialog flex flex-col items-center justify-center text-center max-w-sm w-full py-8 px-6 animate-fade-in">
          <div className="global-loader-spinner"></div>
          <h3 style={{ marginTop: '1.5rem', color: 'var(--text)', fontWeight: 800, fontSize: '1.25rem' }}>
            {txLoadingMessage || 'Processing Transaction...'}
          </h3>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', marginTop: '0.5rem', fontWeight: 500 }}>
            Please wait. Do not close this window.
          </p>
        </div>
      </div>
    );
  };

  return (
    <div className={isConnected ? "wc-shell animate-fade-in" : "min-h-screen animate-fade-in relative"}>
      {isConnected && (
        <div className="wc-orbs" aria-hidden="true">
          <span className="wc-orb wc-orb--peach" />
          <span className="wc-orb wc-orb--amber" />
          <span className="wc-orb wc-orb--coral" />
        </div>
      )}
      {isNetworkMismatch && (
        <div className="network-alert">
          <div className="network-alert__content">
            <div className="network-alert__icon">
              <AlertTriangle size={20} />
            </div>
            <div className="network-alert__text">
              <h4>Network Mismatch</h4>
              <p>
                Connected to Chain ID <b>{chainId}</b>, but this app requires a supported active chain.
              </p>
            </div>
          </div>
          <button 
            className="network-alert__action"
            onClick={() => switchNetwork(defaultChainId)}
          >
            Switch to {getDefaultChainName()}
          </button>
        </div>
      )}

      {/* Navigation now lives in the sidebar; Disconnect moved to its footer. */}
      {isConnected && <Sidebar />}
      <div className={isConnected ? "wc-content" : undefined}>
        {isConnected && <Navbar />}
        <main className={isConnected ? "wc-main animate-fade-in" : "animate-fade-in"}>
          <Suspense fallback={<div className="wallet-card route-loading" role="status">Loading view…</div>}>
            {renderCurrentView()}
          </Suspense>
        </main>
      </div>
      {isConnected && !isNetworkMismatch && profileLoaded && !username && !usernameDeferred && (
        <UsernameModal onSkip={() => setUsernameDeferred(true)} />
      )}
      {renderGlobalLoader()}
    </div>
  );
}

export default App;
