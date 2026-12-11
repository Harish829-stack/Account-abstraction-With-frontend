/** Glossy 42px brand-gradient tile that frames a lucide icon in section headers. */
export default function IconTile({ icon, size = 'md', soft = false, className = '' }) {
  const Icon = icon;
  const classes = ['wc-icon-tile', size === 'sm' && 'wc-icon-tile--sm', soft && 'wc-icon-tile--soft', className].filter(Boolean).join(' ');
  return (
    <span className={classes} aria-hidden="true">
      <Icon strokeWidth={1.9} />
    </span>
  );
}
