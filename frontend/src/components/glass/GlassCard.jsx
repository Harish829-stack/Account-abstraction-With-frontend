import { useRef } from 'react';

const MAX_TILT_DEG = 3.5;

// Tilt only for fine pointers that hover, and never under reduced motion.
const canTilt = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(hover: hover) and (pointer: fine)').matches &&
  !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Frosted glass surface. `tilt` adds a subtle pointer-follow 3D tilt (Dashboard tiles only).
 * The tilt writes the transform straight to the DOM node, so it never triggers a React render.
 */
export default function GlassCard({ as = 'div', tilt = false, panel = false, className = '', children, ...rest }) {
  const Tag = as;
  const ref = useRef(null);

  const tiltHandlers = tilt
    ? {
        onMouseMove: (event) => {
          const el = ref.current;
          if (!el || !canTilt()) return;
          const rect = el.getBoundingClientRect();
          const x = (event.clientX - rect.left) / rect.width - 0.5;
          const y = (event.clientY - rect.top) / rect.height - 0.5;
          el.style.transform = `perspective(1000px) rotateX(${(-y * MAX_TILT_DEG * 2).toFixed(2)}deg) rotateY(${(x * MAX_TILT_DEG * 2).toFixed(2)}deg) translateY(-4px)`;
        },
        onMouseLeave: () => {
          if (ref.current) ref.current.style.transform = '';
        },
      }
    : {};

  const base = panel ? 'wc-panel' : 'wc-card';
  return (
    <Tag ref={ref} className={`${base} ${className}`.trim()} {...tiltHandlers} {...rest}>
      {children}
    </Tag>
  );
}
