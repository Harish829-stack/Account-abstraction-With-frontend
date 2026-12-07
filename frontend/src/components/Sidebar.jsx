import { useId } from 'react';
import { House, Fuel, Bot, History, Droplets, ShieldCheck, LogOut } from 'lucide-react';
import { useAppContext } from '../context/AppContext';
import { useToast } from '../context/ToastContext';
import WalletCopilotLogo from './WalletCopilotLogo';

// Same item behaviour as the former top navigation: same views, labels, order,
// disabled rule, badge and click handling (preventDefault, then setCurrentView).
function NavItem({ viewId, icon, label, disabled = false, badge = "", currentView, setCurrentView }) {
  const Icon = icon;
  const isActive = currentView === viewId;

  return (
    <a
      href="#"
      onClick={(e) => {
        e.preventDefault();
        if (!disabled) setCurrentView(viewId);
      }}
      className={`wc-nav__item ${isActive ? 'is-active' : ''} ${disabled ? 'is-disabled' : ''}`}
      title={disabled ? "Connect Smart Account First" : ""}
      aria-current={isActive ? 'page' : undefined}
      data-tip={label}
    >
      <Icon strokeWidth={1.75} aria-hidden="true" />
      <span className="wc-nav__label">{label}</span>
      {badge && <span className="wc-nav__badge">{badge}</span>}
    </a>
  );
}

function SidebarWave() {
  const id = `wc-wave-${useId().replace(/:/g, '')}`;
  return (
    <svg className="wc-sidebar__wave" viewBox="0 0 284 170" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="var(--brand)" stopOpacity="0.35" />
          <stop offset="1" stopColor="var(--brand-amber)" stopOpacity="0.85" />
        </linearGradient>
      </defs>
      <path d="M0 170V150C40 125 100 135 150 120C200 105 240 70 284 60V170Z" fill={`url(#${id})`} opacity="0.55" />
      <path d="M90 170C150 140 200 110 284 95V170Z" fill={`url(#${id})`} opacity="0.8" />
    </svg>
  );
}

export default function Sidebar() {
  const { eoaAddress, smartAccountAddress, disconnect, currentView, setCurrentView, isMultisigOwner } = useAppContext();
  const toast = useToast();

  if (!eoaAddress) return null;

  return (
    <aside className="wc-sidebar" aria-label="Primary">
      <SidebarWave />

      <a className="wc-brand" href="#" onClick={(e) => { e.preventDefault(); setCurrentView("home"); }}>
        <WalletCopilotLogo className="wc-brand__logo" />
        <span className="wc-brand__text">
          <span className="wc-brand__name">Wallet<br />Copilot</span>
          <span className="wc-brand__tag">Plan. Track. Grow.</span>
        </span>
      </a>

      <nav aria-label="Sub Tabs" className="wc-nav">
        <NavItem
          viewId="home"
          icon={House}
          label="Dashboard"
          currentView={currentView}
          setCurrentView={setCurrentView}
        />
        <NavItem
          viewId="paymaster"
          icon={Fuel}
          label="Gas Sponsorship"
          disabled={!smartAccountAddress}
          badge="Paymaster"
          currentView={currentView}
          setCurrentView={setCurrentView}
        />
        <NavItem
          viewId="chatbot"
          icon={Bot}
          label="Wallet Copilot"
          disabled={!smartAccountAddress}
          currentView={currentView}
          setCurrentView={setCurrentView}
        />
        <NavItem
          viewId="history"
          icon={History}
          label="UserOp History"
          disabled={!smartAccountAddress}
          currentView={currentView}
          setCurrentView={setCurrentView}
        />
        <NavItem
          viewId="mint-usdc"
          icon={Droplets}
          label="Mint USDC (Faucet)"
          disabled={!smartAccountAddress}
          currentView={currentView}
          setCurrentView={setCurrentView}
        />
        {isMultisigOwner && (
          <NavItem
            viewId="admin"
            icon={ShieldCheck}
            label="Admin Control"
            currentView={currentView}
            setCurrentView={setCurrentView}
          />
        )}
      </nav>

      <div className="wc-sidebar__spacer" />
      <hr className="wc-sidebar__divider" />

      {/* Disconnect moved here from the top bar; same handler as before. */}
      <div className="wc-nav">
        <button
          type="button"
          className="wc-nav__item wc-nav__item--danger"
          data-tip="Disconnect"
          onClick={() => {
            toast.info('Disconnected signer session');
            disconnect();
          }}
        >
          <LogOut strokeWidth={1.75} aria-hidden="true" />
          <span className="wc-nav__label">Disconnect</span>
        </button>
      </div>
    </aside>
  );
}
