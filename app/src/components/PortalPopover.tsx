import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

interface PortalPopoverProps {
  open: boolean;
  anchorRect: DOMRect | null;
  onClose: () => void;
  align?: "left" | "right";
  placement?: "bottom" | "top";
  offset?: number;
  width?: number;
  children: ReactNode;
}

export function PortalPopover({
  open,
  anchorRect,
  onClose,
  align = "left",
  placement = "bottom",
  offset = 8,
  width,
  children,
}: PortalPopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number }>({ top: -9999, left: -9999 });

  useLayoutEffect(() => {
    if (!open || !anchorRect) return;
    const el = ref.current;
    const popW = el?.offsetWidth || width || 200;
    const popH = el?.offsetHeight || 160;
    const pad = 10;

    let left = align === "right" ? anchorRect.right - popW : anchorRect.left;
    left = Math.max(pad, Math.min(window.innerWidth - popW - pad, left));

    let top = placement === "top" ? anchorRect.top - popH - offset : anchorRect.bottom + offset;
    if (placement === "bottom" && top + popH > window.innerHeight - pad) {
      top = Math.max(pad, anchorRect.top - popH - offset);
    } else if (placement === "top" && top < pad) {
      top = Math.min(window.innerHeight - popH - pad, anchorRect.bottom + offset);
    }
    setPos({ top, left });
  }, [open, anchorRect, align, placement, offset, width]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open || !anchorRect) return null;

  return createPortal(
    <div
      ref={ref}
      style={{
        position: "fixed",
        top: pos.top,
        left: pos.left,
        width: width ? `${width}px` : undefined,
        maxWidth: "calc(100vw - 20px)",
        maxHeight: "calc(100dvh - 24px)",
        background: "var(--surface-elevated)",
        border: "1px solid var(--border-strong)",
        boxShadow: "var(--shadow-float)",
        transformOrigin: placement === "top" ? "bottom center" : "top center",
        zIndex: 80,
      }}
      className="hato-anim-popover rounded-2xl overflow-hidden"
    >
      {children}
    </div>,
    document.body,
  );
}
