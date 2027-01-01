/** Three spans, each inside the one above, and the orange one is where the time went. The app draws the same. */
export const Logo = ({ size = 26 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M2 4h20v4H2z" fill="currentColor" />
    <path d="M5 10h15v4H5z" fill="currentColor" opacity=".45" />
    <path d="M9 16h11v4H9z" fill="var(--wait-fill)" />
  </svg>
)
