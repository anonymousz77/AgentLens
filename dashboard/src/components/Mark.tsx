export default function Mark({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <circle cx="16" cy="16" r="12.5" stroke="#e2b33c" strokeWidth="2" />
      <circle cx="16" cy="16" r="5" stroke="#e2b33c" strokeWidth="2" />
      <path d="M16 16c3-1.1 6.6-4.6 9-9" stroke="#f0533e" strokeWidth="2.2" strokeLinecap="round" />
      <circle cx="16" cy="16" r="1.8" fill="#ede6d6" />
    </svg>
  );
}
