/** Primary (brand gradient), secondary (glass) or danger (tinted glass) button. Passes every prop through. */
export default function GlassButton({ variant = 'primary', size, block = false, className = '', type = 'button', children, ...rest }) {
  const classes = [
    'wc-btn',
    variant === 'secondary' && 'wc-btn--secondary',
    variant === 'danger' && 'wc-btn--danger',
    size === 'sm' && 'wc-btn--sm',
    block && 'wc-btn--block',
    className,
  ].filter(Boolean).join(' ');
  return (
    <button type={type} className={classes} {...rest}>
      {children}
    </button>
  );
}
