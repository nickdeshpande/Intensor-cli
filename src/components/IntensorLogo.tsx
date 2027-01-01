interface IntensorLogoProps {
  size?: number;
  className?: string;
  label?: string;
}

/**
 * Exact Intensor v4.0.0 geometric mark.
 * Uses CSS variable --logo-blade so blades invert cleanly across Dark (#F4F5F7) and Light (#050507) themes.
 */
export function IntensorLogo({ size = 32, className = '', label = 'Intensor' }: IntensorLogoProps) {
  const height = Math.round((size * 68) / 60);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 60 68"
      width={size}
      height={height}
      className={className}
      role="img"
      aria-label={label}
    >
      <path d="M6 23L38 4V34L22 25L6 41V23Z" fill="var(--logo-blade)" />
      <path d="M22 43L38 34L54 18V45L22 64V43Z" fill="var(--logo-blade)" />
      <path d="M22 25L38 34L22 43V25Z" fill="#b8e27f" />
    </svg>
  );
}
