import type { SlotKey } from "./types";

export type DrawerState =
  | { open: false }
  | { open: true; mode: "create" }
  | { open: true; mode: "edit"; providerUid: string };

export type DeleteConfirmState =
  | null
  | {
      kind: "provider";
      providerUid: string;
      title: string;
      boundSlots: SlotKey[];
      modelCount: number;
    }
  | {
      kind: "model";
      providerUid: string;
      modelUid: string;
      title: string;
      boundSlots: SlotKey[];
    };

export type ModelsToastFn = (input: {
  title: string;
  description?: string;
  status?: "info" | "success" | "error";
  action?: { label: string; onClick: () => void };
  duration?: number;
}) => void;
