import { BookmarkPlus, Download, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useAppData } from "../state/AppDataContext.js";
import { useConnection } from "../state/ConnectionContext.js";
import { useHatoUi } from "../state/UiContext.js";

export function MediaLightbox() {
  const { lightboxMedia, setLightboxMedia, pushToast } = useHatoUi();
  const { api, bridge } = useConnection();
  const { refreshLibrary } = useAppData();
  const [src, setSrc] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!lightboxMedia || !api) {
      setSrc(null);
      return;
    }
    let active = true;
    void api
      .resolveMediaUrl(lightboxMedia.media_id)
      .then((u) => {
        if (active) setSrc(u);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [lightboxMedia, api]);

  if (!lightboxMedia) return null;

  const handleDownload = async () => {
    const filename = lightboxMedia.filename || "hato-media";
    try {
      const saved = await bridge.media.saveToDisk(
        lightboxMedia.media_id,
        filename,
        src ?? undefined,
      );
      if (saved) {
        if (bridge.kind === "tauri-desktop") {
          pushToast("已保存到本机", "success");
        }
        return;
      }
      if (bridge.kind === "tauri-desktop") {
        return;
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "保存失败", "danger");
      return;
    }
    if (!src) return;
    const a = document.createElement("a");
    a.href = src;
    a.download = filename;
    a.click();
  };

  const handleSaveToLibrary = async () => {
    if (!api || saving) return;
    setSaving(true);
    try {
      await api.createLibraryItem({
        title: lightboxMedia.filename || "收藏图片",
        summary: `从对话收藏：${lightboxMedia.filename || "图片"}`,
        reason: "用户手动收藏",
        media_id: lightboxMedia.media_id,
      });
      await refreshLibrary();
      pushToast("已存入小本本", "success");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "收藏失败", "danger");
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="hato-anim-backdrop fixed inset-0 z-[100] flex flex-col items-center justify-center bg-black/82 p-4 backdrop-blur-sm"
      onClick={() => setLightboxMedia(null)}
    >
      <div
        className="absolute top-4 right-4 flex items-center gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={() => void handleSaveToLibrary()}
          disabled={saving}
          className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white/12 px-3.5 text-xs text-white transition hover:bg-white/20 disabled:opacity-50"
        >
          <BookmarkPlus className="size-4" />
          <span>{saving ? "保存中…" : "存入小本本"}</span>
        </button>
        <button
          type="button"
          onClick={() => void handleDownload()}
          disabled={!src}
          className="inline-flex h-9 items-center gap-1.5 rounded-full bg-white/12 px-3.5 text-xs text-white transition hover:bg-white/20 disabled:opacity-50"
        >
          <Download className="size-4" />
          <span>保存到本机</span>
        </button>
        <button
          type="button"
          onClick={() => setLightboxMedia(null)}
          aria-label="关闭预览"
          className="inline-flex size-9 items-center justify-center rounded-full bg-white/12 text-white transition hover:bg-white/20"
        >
          <X className="size-4" />
        </button>
      </div>

      {src ? (
        <img
          src={src}
          alt={lightboxMedia.filename}
          onClick={(e) => e.stopPropagation()}
          className="hato-anim-modal max-h-[84dvh] max-w-[92vw] rounded-2xl object-contain shadow-2xl"
        />
      ) : (
        <div className="text-xs text-white/70">加载中…</div>
      )}
    </div>,
    document.body,
  );
}
