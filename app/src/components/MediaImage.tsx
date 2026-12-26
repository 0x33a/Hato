import { useEffect, useState } from "react";
import { useConnection } from "../state/ConnectionContext.js";

interface MediaImageProps {
  mediaId: string;
  alt: string;
  variant?: "thumb" | "orig";
  className?: string;
  onClick?: () => void;
}

export function MediaImage({ mediaId, alt, variant, className = "", onClick }: MediaImageProps) {
  const { api, sessionVersion } = useConnection();
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    if (!api) return;
    void api
      .resolveMediaUrl(mediaId, variant ? { variant } : undefined)
      .then((url) => {
        if (active) setSrc(url);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [api, mediaId, variant, sessionVersion]);

  if (failed) {
    return (
      <div
        className={`flex items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--surface)] text-xs text-[var(--text-muted)] ${className}`}
      >
        图片加载失败
      </div>
    );
  }

  if (!src) {
    return (
      <div
        className={`animate-pulse rounded-2xl bg-[var(--surface)] ${className}`}
        aria-label={alt}
      />
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      onClick={onClick}
      onError={() => setFailed(true)}
      className={className}
    />
  );
}
