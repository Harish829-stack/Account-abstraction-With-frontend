/** Status pill in tinted glass. tone: success | warning | danger | info | brand | neutral. */
export default function Chip({ tone = 'neutral', dot = false, pulse = false, mono = false, className = '', children, ...rest }) {
  const classes = ['wc-chip', tone !== 'neutral' && `wc-chip--${tone}`, mono && 'wc-chip--mono', className].filter(Boolean).join(' ');
  const dotTone = { success: '', warning: ' wc-dot--warning', danger: ' wc-dot--danger', info: ' wc-dot--info', brand: ' wc-dot--brand', neutral: ' wc-dot--muted' }[tone] ?? '';
  return (
    <span className={classes} {...rest}>
      {dot && <span className={`wc-dot${dotTone}${pulse ? ' wc-dot--pulse' : ''}`} aria-hidden="true" />}
      {children}
    </span>
  );
}
