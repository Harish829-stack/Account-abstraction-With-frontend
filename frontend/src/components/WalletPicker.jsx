import { useEffect } from 'react';
import { Wallet } from 'lucide-react';

/** Lets the user choose between the wallets found through EIP-6963. Wallets that announce late show up live. */
export default function WalletPicker({ wallets, onSelect, onClose }) {
  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <div className="confirm-dialog__backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wallet-picker-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <h2 id="wallet-picker-title">Choose a wallet</h2>
        <p>These wallets are installed in your browser.</p>
        <ul className="wallet-picker__list">
          {wallets.map((wallet, index) => (
            <li key={wallet.uuid}>
              <button type="button" className="wallet-picker__option" onClick={() => onSelect(wallet)} autoFocus={index === 0}>
                {wallet.icon
                  ? <img src={wallet.icon} alt="" width="32" height="32" />
                  : <Wallet size={32} aria-hidden="true" />}
                <span className="wallet-picker__text">
                  <span>{wallet.name}</span>
                  <small>{wallet.rdns}</small>
                </span>
              </button>
            </li>
          ))}
        </ul>
        <div className="confirm-dialog__actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
        </div>
      </section>
    </div>
  );
}
