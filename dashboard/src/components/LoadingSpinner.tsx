export default function LoadingSpinner({ size = 20, label = "Loading" }: { size?: number; label?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="var(--gold)"
      strokeWidth="2"
      strokeLinecap="round"
      role="img"
      aria-label={label}
      style={{ animation: "spin 0.9s linear infinite" }}
    >
      <circle cx="12" cy="12" r="10" stroke="var(--bg-raised)" />
      <path d="M12 2a10 10 0 0 1 10 10" />
    </svg>
  );
}
