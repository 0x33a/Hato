import type { Dispatch, SetStateAction } from "react";
import type { HatoConfig } from "@/api";
import { ConsoleInput } from "@/components/console/ConsolePrimitives";
import { generalGroups } from "@/components/console/settings/general/groups";
import { SettingsCardGroup, SettingsRow } from "@/components/console/settings/Primitives";

interface GeneralPathsGroupProps {
  draft: HatoConfig;
  setDraft: Dispatch<SetStateAction<HatoConfig>>;
}

export function GeneralPathsGroup({
  draft,
  setDraft,
}: GeneralPathsGroupProps) {
  return (
    <SettingsCardGroup
      id="general-paths"
      title={generalGroups.paths}
      description="底层存储与目录位置（修改后需重启 Hato 服务生效，请确保目标路径存在或可写）"
    >
      <SettingsRow title="SQLite 数据库 (sqlite)" description="主数据库文件路径">
        <div className="w-full sm:w-72">
          <ConsoleInput
            size="sm"
            value={draft.paths.sqlite}
            onChange={(v) =>
              setDraft((p) => ({ ...p, paths: { ...p.paths, sqlite: v } }))
            }
            className="font-mono"
          />
        </div>
      </SettingsRow>
      <SettingsRow title="工作区目录 (workspaces_dir)" description="Worker 隔离/任务工作区根目录">
        <div className="w-full sm:w-72">
          <ConsoleInput
            size="sm"
            value={draft.paths.workspaces_dir}
            onChange={(v) =>
              setDraft((p) => ({ ...p, paths: { ...p.paths, workspaces_dir: v } }))
            }
            className="font-mono"
          />
        </div>
      </SettingsRow>
      <SettingsRow title="提示词目录 (prompts_dir)" description="系统与角色提示词目录">
        <div className="w-full sm:w-72">
          <ConsoleInput
            size="sm"
            value={draft.paths.prompts_dir}
            onChange={(v) =>
              setDraft((p) => ({ ...p, paths: { ...p.paths, prompts_dir: v } }))
            }
            className="font-mono"
          />
        </div>
      </SettingsRow>
      <SettingsRow title="技能目录 (skills_dir)" description="可选自定义 Skills 根目录；留空使用默认路径">
        <div className="w-full sm:w-72">
          <ConsoleInput
            size="sm"
            value={draft.paths.skills_dir ?? ""}
            onChange={(v) =>
              setDraft((p) => {
                const nextPaths = { ...p.paths };
                if (v.trim() === "") delete nextPaths.skills_dir;
                else nextPaths.skills_dir = v;
                return { ...p, paths: nextPaths };
              })
            }
            placeholder="默认 ~/.hato/skills"
            className="font-mono"
          />
        </div>
      </SettingsRow>
    </SettingsCardGroup>
  );
}
