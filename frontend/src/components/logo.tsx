// Brand mark. Colours come from CSS variables so it adapts to light and dark.
export function Logo({ size = 32 }: { size?: number }) {
  const blade = 'M32 30 C32 14 40 8 56 8 C56 24 50 30 32 30 Z';
  const fills = ['var(--accent)', 'var(--primary)', 'var(--logo-deep)', 'var(--primary)'];
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      {fills.map((f, i) => <path key={i} d={blade} fill={f} transform={`rotate(${i * 90} 32 32)`} />)}
    </svg>
  );
}
