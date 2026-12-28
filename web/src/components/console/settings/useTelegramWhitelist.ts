import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { api, type HatoConfig, type TelegramUserProfile } from "@/api";
import type { SettingsPanelProps } from "@/components/console/settings/types";

/** Telegram owner whitelist editing plus lazy profile (avatar/name) loading. */
export function useTelegramWhitelist(
  draft: HatoConfig,
  setDraft: Dispatch<SetStateAction<HatoConfig>>,
  onToast: SettingsPanelProps["onToast"],
) {
  const [newTgIdInput, setNewTgIdInput] = useState("");
  const [tgProfiles, setTgProfiles] = useState<Record<string, TelegramUserProfile>>({});
  const [loadingTgProfiles, setLoadingTgProfiles] = useState(false);

  const loadTgProfiles = useCallback(
    async (userIds: Array<string | number>, refresh = false) => {
      const clean = userIds.map((v) => String(v).trim()).filter(Boolean);
      if (clean.length === 0) return;
      setLoadingTgProfiles(true);
      try {
        const res = await api.fetchTelegramUsers(clean, refresh);
        setTgProfiles((prev) => {
          const next = { ...prev };
          for (const profile of res.profiles) {
            next[profile.id] = profile;
          }
          return next;
        });
      } catch (err) {
        if (refresh) {
          onToast({
            title: "拉取 Telegram 头像与资料失败",
            description: err instanceof Error ? err.message : String(err),
            status: "error",
          });
        }
      } finally {
        setLoadingTgProfiles(false);
      }
    },
    [onToast],
  );

  const tgWhitelistIds = draft.owner.channels.tg.user_ids;
  const tgWhitelistKey = tgWhitelistIds.map((id) => String(id).trim()).filter(Boolean).join(",");

  const tgProfilesRef = useRef(tgProfiles);
  tgProfilesRef.current = tgProfiles;
  const loadTgProfilesRef = useRef(loadTgProfiles);
  loadTgProfilesRef.current = loadTgProfiles;

  useEffect(() => {
    const missing = tgWhitelistKey
      .split(",")
      .filter((id) => id.length > 0 && !tgProfilesRef.current[id]);
    if (missing.length > 0) {
      void loadTgProfilesRef.current(missing, false);
    }
  }, [tgWhitelistKey]);

  const handleAddTgWhitelistIds = () => {
    const tokens = newTgIdInput
      .split(/[\s,，]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (tokens.length === 0) return;

    const existingSet = new Set(tgWhitelistIds.map((id) => String(id).trim()));
    const added: Array<string | number> = [];
    for (const tok of tokens) {
      if (existingSet.has(tok)) continue;
      existingSet.add(tok);
      added.push(/^\d+$/.test(tok) ? Number(tok) : tok);
    }
    if (added.length === 0) {
      setNewTgIdInput("");
      onToast({ title: "该 Telegram ID 已在白名单中", status: "info" });
      return;
    }

    setDraft((p) => ({
      ...p,
      owner: {
        ...p.owner,
        channels: {
          ...p.owner.channels,
          tg: {
            user_ids: [...p.owner.channels.tg.user_ids, ...added],
          },
        },
      },
    }));
    setNewTgIdInput("");
    void loadTgProfiles(added, false);
  };

  const handleRemoveTgWhitelistId = (targetId: string) => {
    setDraft((p) => ({
      ...p,
      owner: {
        ...p.owner,
        channels: {
          ...p.owner.channels,
          tg: {
            user_ids: p.owner.channels.tg.user_ids.filter((id) => String(id) !== targetId),
          },
        },
      },
    }));
  };

  return {
    tgWhitelistIds,
    tgProfiles,
    loadingTgProfiles,
    loadTgProfiles,
    newTgIdInput,
    setNewTgIdInput,
    handleAddTgWhitelistIds,
    handleRemoveTgWhitelistId,
  };
}
