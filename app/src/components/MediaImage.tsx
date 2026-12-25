import { useEffect, useState } from "react";
import { useHatoApp } from "../state/AppContext.js";

interface MediaImageProps {
  mediaId: string;
  alt: string;
  className?: string;
  onClick?: () => void;
}

export function MediaImage({ mediaId, alt, className = "", onClick }: MediaImageProps) {
  const { client } = useHatoApp();
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    if (!client) return;
    void client.api
      .resolveMediaUrl(mediaId)
      .then((url) => {
        if (active) setSrc(url);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [client, mediaId]);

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
      className={className}
    />
  );
}
