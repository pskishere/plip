interface PlipLogoProps {
  size?: number;
  className?: string;
}

export function PlipLogo({ size = 34, className = '' }: PlipLogoProps) {
  return (
    <img
      src={`${import.meta.env.BASE_URL}plip-logo-192.png`}
      width={size}
      height={size}
      alt=""
      className={className}
    />
  );
}
