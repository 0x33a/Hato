import { Plus, RefreshCw, Trash2, User } from "lucide-react";
import type { TelegramUserProfile } from "@/api";
import { ConsoleInput } from "@/components/console/ConsolePrimitives";
import { generalGroups } from "@/components/console/settings/general/groups";
import { SettingsCardGroup } from "@/components/console/settings/Primitives";
import { getAvatarInitials, getAvatarTone } from "@/components/console/settings/types";
import { Button } from "@/components/motion/button";
import { cn } from "@/lib/utils";

interface GeneralTelegramGroupProps {
  tgWhitelistIds: Array<string | number>;
  tgProfiles: Record<string, TelegramUserProfile>;
  loadingTgProfiles: boolean;
  loadTgProfiles: (ids: Array<string | number>, forceRefresh?: boolean) => Promise<void>;
  newTgIdInput: string;
  setNewTgIdInput: (value: string) => void;
  handleAddTgWhitelistIds: () => void;
  handleRemoveTgWhitelistId: (idStr: string) => void;
}

export function GeneralTelegramGroup({
  tgWhitelistIds,
  tgProfiles,
  loadingTgProfiles,
  loadTgProfiles,
  newTgIdInput,
  setNewTgIdInput,
  handleAddTgWhitelistIds,
  handleRemoveTgWhitelistId,
}: GeneralTelegramGroupProps) {
  return (
    <SettingsCardGroup
      id="general-telegram"
      title={generalGroups.telegram}
      description="仅列表中的账号可通过 Telegram Bot 发起私聊"
      actions={
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loadingTgProfiles || tgWhitelistIds.length === 0}
          onClick={() => void loadTgProfiles(tgWhitelistIds, true)}
        >
          <RefreshCw className={`size-3.5 ${loadingTgProfiles ? "animate-spin" : ""}`} />
          刷新用户资料
        </Button>
      }
    >
      <div className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
        <div className="flex-1">
          <ConsoleInput
            size="sm"
            value={newTgIdInput}
            onChange={setNewTgIdInput}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddTgWhitelistIds();
              }
            }}
            placeholder="输入 Telegram 用户 ID（支持逗号分隔）"
          />
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={handleAddTgWhitelistIds}
          disabled={!newTgIdInput.trim()}
        >
          <Plus className="size-3.5" />
          添加到白名单
        </Button>
      </div>

      {tgWhitelistIds.length === 0 ? (
        <div className="px-4 py-8 text-center text-xs text-muted-foreground">
          暂无 Telegram 白名单用户，请在上方输入用户 ID 添加。
        </div>
      ) : (
        tgWhitelistIds.map((rawId) => {
          const idStr = String(rawId).trim();
          const profile = tgProfiles[idStr];
          const initials = getAvatarInitials(idStr, profile?.displayName);
          const tone = getAvatarTone(idStr);

          return (
            <div
              key={idStr}
              className="flex items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-muted/20"
            >
              <div className="flex min-w-0 items-center gap-3">
                {profile?.avatarDataUrl ? (
                  <img
                    src={profile.avatarDataUrl}
                    alt={profile.displayName || idStr}
                    className="size-9 shrink-0 rounded-full object-cover ring-1 ring-border/80"
                  />
                ) : profile?.displayName ? (
                  <div
                    className={cn(
                      "grid size-9 shrink-0 place-items-center rounded-full border text-xs font-semibold",
                      tone,
                    )}
                  >
                    {initials}
                  </div>
                ) : (
                  <div className="grid size-9 shrink-0 place-items-center rounded-full border border-border/70 bg-muted/50 text-muted-foreground">
                    <User className="size-4" />
                  </div>
                )}

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {profile?.displayName || `用户 ${idStr}`}
                    </span>
                    {profile?.username ? (
                      <span className="font-mono text-xs text-muted-foreground">
                        @{profile.username}
                      </span>
                    ) : null}
                    {profile && !profile.ok ? (
                      <span
                        title={profile.error}
                        className="text-[11px] text-muted-foreground/75"
                      >
                        未同步资料
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                    ID: {idStr}
                  </div>
                </div>
              </div>

              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={`移除用户 ${idStr}`}
                onClick={() => handleRemoveTgWhitelistId(idStr)}
                className="shrink-0 text-muted-foreground hover:text-destructive"
              >
                <Trash2 className="size-4" />
              </Button>
            </div>
          );
        })
      )}
    </SettingsCardGroup>
  );
}
