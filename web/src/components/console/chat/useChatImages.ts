import type { ChangeEvent, ClipboardEvent, Dispatch, SetStateAction } from "react";
import type { PendingImage } from "@/lib/chat-panel-helpers";

export function useChatImages(
  pendingImages: PendingImage[],
  setPendingImages: Dispatch<SetStateAction<PendingImage[]>>,
) {
  const readFileAsPendingImage = (file: File): Promise<PendingImage | null> =>
    new Promise((resolve) => {
      if (!file.type.startsWith("image/")) {
        resolve(null);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        if (comma < 0) {
          resolve(null);
          return;
        }
        resolve({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          data: result.slice(comma + 1),
          mimeType: file.type,
          previewUrl: result,
          name: file.name || "image",
        });
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });

  const appendFiles = async (files: FileList | File[]) => {
    const arr = Array.from(files).slice(0, Math.max(0, 4 - pendingImages.length));
    const parsed = (await Promise.all(arr.map(readFileAsPendingImage))).filter(
      (img): img is PendingImage => img !== null,
    );
    if (parsed.length > 0) {
      setPendingImages((prev) => [...prev, ...parsed].slice(0, 4));
    }
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) {
      void appendFiles(e.target.files);
      e.target.value = "";
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.some((f) => f.type.startsWith("image/"))) {
      e.preventDefault();
      void appendFiles(files);
    }
  };

  return { handleFileChange, handlePaste };
}
