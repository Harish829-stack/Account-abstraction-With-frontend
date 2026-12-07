import { useId } from 'react';

/**
 * Wallet Copilot "W" monogram: two overlapping rounded strokes.
 * Left stroke runs brand-deep → brand, right stroke brand → amber; the right
 * stroke is drawn on top with a thin cream keyline so the overlap reads as two
 * layered ribbons rather than one flat letter.
 */
export default function WalletCopilotLogo({ className = '', title = 'Wallet Copilot' }) {
  const uid = useId().replace(/:/g, '');
  const left = `wc-left-${uid}`;
  const right = `wc-right-${uid}`;
  return (
    <svg className={className} viewBox="0 0 64 44" fill="none" role="img" aria-label={title}>
      <defs>
        <linearGradient id={left} x1="6" y1="8" x2="32" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--brand-deep)" />
          <stop offset="1" stopColor="var(--brand)" />
        </linearGradient>
        <linearGradient id={right} x1="26" y1="36" x2="58" y2="6" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--brand)" />
          <stop offset="1" stopColor="var(--brand-amber)" />
        </linearGradient>
      </defs>
      <path d="M8.5 9.5 L19.5 33 L31 13.5" stroke={`url(#${left})`} strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
      {/* keyline separates the overlapping ribbon from the one beneath */}
      <path d="M25.5 13.5 L37 33 L55.5 8.5" stroke="var(--bg)" strokeOpacity="0.9" strokeWidth="12" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M25.5 13.5 L37 33 L55.5 8.5" stroke={`url(#${right})`} strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
