import { ArrowUpRight, Check, RotateCcw, Save } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useTheme } from "next-themes";
import { useEffect, useMemo, useRef, useState } from "react";
import { SecretsAndProbePanel } from "@/components/console/SecretsAndProbePanel";
import { SettingsSearchContext } from "@/components/console/settings/Primitives";
import { GatewaySection } from "@/components/console/settings/GatewaySection";
import { GeneralSection } from "@/components/console/settings/GeneralSection";
import {
  BrowserSection,
  ProxySection,
  SearchSection,
} from "@/components/console/settings/NetworkWebSections";
import { PersonaSection } from "@/components/console/settings/PersonaSection";
import { SettingsModals } from "@/components/console/settings/SettingsModals";
import { SettingsSidebar } from "@/components/console/settings/SettingsSidebar";
import {
  SETTINGS_NAV_ITEMS,
  type SettingsPanelProps,
  type SettingsSectionId,
  VALID_SETTINGS_SECTIONS,
} from "@/components/console/settings/types";
import { useSettingsDraft } from "@/components/console/settings/useSettingsDraft";
import { useSettingsSave } from "@/components/console/settings/useSettingsSave";
import { useTelegramWhitelist } from "@/components/console/settings/useTelegramWhitelist";
import { useWorkerCliProbes } from "@/components/console/settings/useWorkerCliProbes";
import { WorkerSection } from "@/components/console/settings/WorkerSection";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button, StatefulButton } from "@/components/motion/button";
import { EASE_OUT, SPRING_LAYOUT } from "@/lib/ease";

export { type SettingsPanelProps, type SettingsSectionId, VALID_SETTINGS_SECTIONS };

export function SettingsPanel({
  initialConfig,
  secretStates,
  activeSection,
  onSectionChange,
  onBack,
  onSavedConfig,
  onSecretsUpdated,
  onToast,
}: SettingsPanelProps) {
  const { theme, setTheme } = useTheme();
  const [vmConfirmOpen, setVmConfirmOpen] = useState(false);
  const reduceMotion = useReducedMotion();
  const [searchQuery, setSearchQuery] = useState("");
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);

  const {
    draft,
    setDraft,
    isDirty,
    handleReset,
    proxies,
    proxyIds,
    lastProxyUrls,
    setLastProxyUrls,
    addProxyRule,
    updateProxyRule,
    removeProxyRule,
    browserCfg,
    setBrowserCfg,
    searchCfg,
    setSearchCfg,
    consoleCfg,
    setConsoleCfg,
    retryCfg,
    envRows,
    updateEnvRows,
    extCliCfg,
    setExtCliCfg,
    applyAllNoApprovalPreset,
    patchBackendConfig,
    setBackendOptionOverride,
    readEnumOverrideValue,
  } = useSettingsDraft(initialConfig, onToast);
  const {
    tgWhitelistIds,
    tgProfiles,
    loadingTgProfiles,
    loadTgProfiles,
    newTgIdInput,
    setNewTgIdInput,
    handleAddTgWhitelistIds,
    handleRemoveTgWhitelistId,
  } = useTelegramWhitelist(draft, setDraft, onToast);
  const {
    cliProbes,
    probingClis,
    loadingModelsByBackend,
    setDiagBackend,
    diagCopied,
    setDiagCopied,
    diagProbe,
    loadCliProbes,
    refreshBackendModels,
    handleCopyDiagnostics,
  } = useWorkerCliProbes(activeSection, onToast);
  const { saveState, handleSave } = useSettingsSave({
    draft,
    setDraft,
    initialConfig,
    onSavedConfig,
    onToast,
  });

  useEffect(() => {
    if (!vmConfirmOpen) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setVmConfirmOpen(false);
      }
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [vmConfirmOpen]);

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  const handleBack = () => {
    if (!onBack) return;
    if (isDirty && !window.confirm("有未保存的设置更改，确定要放弃并返回吗？")) {
      return;
    }
    onBack();
  };

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const isSearching = normalizedSearch.length > 0;
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    contentRef.current?.scrollTo({ top: 0 });
  }, [activeSection, normalizedSearch]);

  const matchingNavItems = useMemo(() => {
    if (!isSearching) return SETTINGS_NAV_ITEMS;
    return SETTINGS_NAV_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(normalizedSearch) ||
        item.keywords.some((kw) => kw.toLowerCase().includes(normalizedSearch)),
    );
  }, [isSearching, normalizedSearch]);

  const activeNavMeta =
    SETTINGS_NAV_ITEMS.find((item) => item.id === activeSection) ?? SETTINGS_NAV_ITEMS[0];

  const renderSectionBody = (sectionId: SettingsSectionId, embedded = false) => {
    switch (sectionId) {
      case "general":
        return (
          <GeneralSection
            draft={draft}
            setDraft={setDraft}
            consoleCfg={consoleCfg}
            setConsoleCfg={setConsoleCfg}
            tgWhitelistIds={tgWhitelistIds}
            tgProfiles={tgProfiles}
            loadingTgProfiles={loadingTgProfiles}
            loadTgProfiles={loadTgProfiles}
            newTgIdInput={newTgIdInput}
            setNewTgIdInput={setNewTgIdInput}
            handleAddTgWhitelistIds={handleAddTgWhitelistIds}
            handleRemoveTgWhitelistId={handleRemoveTgWhitelistId}
            theme={theme}
            setTheme={setTheme}
          />
        );

      case "persona":
        return (
          <PersonaSection
            draft={draft}
            setDraft={setDraft}
            initialLoop={initialConfig.persona?.loop ?? "builtin"}
            onToast={onToast}
          />
        );

      case "gateway":
        return <GatewaySection draft={draft} setDraft={setDraft} retryCfg={retryCfg} />;

      case "worker":
        return (
          <WorkerSection
            draft={draft}
            setDraft={setDraft}
            extCliCfg={extCliCfg}
            setExtCliCfg={setExtCliCfg}
            setVmConfirmOpen={setVmConfirmOpen}
            applyAllNoApprovalPreset={applyAllNoApprovalPreset}
            envRows={envRows}
            updateEnvRows={updateEnvRows}
            cliProbes={cliProbes}
            probingClis={probingClis}
            loadCliProbes={loadCliProbes}
            setDiagCopied={setDiagCopied}
            setDiagBackend={setDiagBackend}
            setBackendOptionOverride={setBackendOptionOverride}
            readEnumOverrideValue={readEnumOverrideValue}
            loadingModelsByBackend={loadingModelsByBackend}
            refreshBackendModels={refreshBackendModels}
            patchBackendConfig={patchBackendConfig}
          />
        );

      case "proxy":
        return (
          <ProxySection
            proxies={proxies}
            proxyIds={proxyIds}
            lastProxyUrls={lastProxyUrls}
            setLastProxyUrls={setLastProxyUrls}
            addProxyRule={addProxyRule}
            updateProxyRule={updateProxyRule}
            removeProxyRule={removeProxyRule}
          />
        );

      case "browser":
        return <BrowserSection browserCfg={browserCfg} setBrowserCfg={setBrowserCfg} />;

      case "search":
        return (
          <SearchSection
            searchCfg={searchCfg}
            setSearchCfg={setSearchCfg}
            webLimits={{
              max_tool_calls_per_turn: draft.web?.max_tool_calls_per_turn,
              max_consecutive_failures: draft.web?.max_consecutive_failures,
            }}
            setWebLimits={(patch) =>
              setDraft((prev) => ({
                ...prev,
                web: {
                  ...prev.web,
                  ...patch,
                },
              }))
            }
          />
        );

      case "secrets":
        return (
          <SecretsAndProbePanel
            embedded={embedded}
            secretStates={secretStates}
            onToast={onToast}
            onSecretsUpdated={onSecretsUpdated}
          />
        );
    }
  };

  const renderSaveActions = () => {
    if (!isDirty && saveState === "idle") return null;
    return (
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border bg-background px-4 py-3 sm:px-8">
        {isDirty && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={saveState === "loading"}
            onClick={handleReset}
          >
            <RotateCcw className="size-3.5" />
            还原更改
          </Button>
        )}
        <StatefulButton
          type="button"
          size="sm"
          state={saveState}
          disabled={!isDirty}
          loadingText="保存中…"
          successText="已保存"
          errorText="保存失败"
          icon={<Save className="size-3.5" />}
          onClick={() => void handleSave()}
        >
          {isDirty ? "保存设置" : "已保存"}
        </StatefulButton>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background md:flex-row">
      {/* Left Settings Sidebar (replaces outer app sidebar while in Settings) */}
      <SettingsSidebar
        onBack={onBack}
        handleBack={handleBack}
        isDirty={isDirty}
        searchQuery={searchQuery}
        setSearchQuery={setSearchQuery}
        mobileSearchOpen={mobileSearchOpen}
        setMobileSearchOpen={setMobileSearchOpen}
        matchingNavItems={matchingNavItems}
        isSearching={isSearching}
        activeSection={activeSection}
        onSectionChange={onSectionChange}
      />

      {/* Right Settings Content Pane */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          ref={contentRef}
          className="mx-auto flex min-h-0 w-full max-w-[880px] flex-1 flex-col gap-7 overflow-y-auto px-4 py-4 sm:px-8 md:py-7"
        >
          {isSearching ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold tracking-tight text-foreground">
                    搜索结果
                  </h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    匹配「{searchQuery.trim()}」的设置分组（{matchingNavItems.length}）
                  </p>
                </div>
              </div>

              {matchingNavItems.length === 0 ? (
                <div className="rounded-xl border border-border/80 bg-card/60 px-6 py-12 text-center text-xs text-muted-foreground">
                  未找到包含「{searchQuery.trim()}」的设置项。
                </div>
              ) : (
                <div className="flex flex-col gap-9">
                  {matchingNavItems.map((item) => (
                    <div key={item.id} className="flex flex-col gap-4">
                      <div className="flex items-center justify-between border-b border-border/70 pb-2">
                        <div className="flex items-center gap-2">
                          <item.icon className="size-4 text-muted-foreground" />
                          <h3 className="text-sm font-semibold text-foreground">{item.label}</h3>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setSearchQuery("");
                            onSectionChange(item.id);
                          }}
                          className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                        >
                          <span>定位到此页</span>
                          <ArrowUpRight className="size-3.5" />
                        </button>
                      </div>
                      <SettingsSearchContext.Provider value={normalizedSearch}>
                        {renderSectionBody(item.id, true)}
                      </SettingsSearchContext.Provider>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={activeSection}
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: -4, transition: { duration: 0.12, ease: EASE_OUT } }}
                transition={reduceMotion ? { duration: 0 } : SPRING_LAYOUT}
                className="flex shrink-0 flex-col gap-7"
              >
                {activeSection !== "secrets" && (
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h2 className="text-base font-semibold tracking-tight text-foreground">
                        {activeNavMeta.label}
                      </h2>
                      {isDirty && (
                        <AnimatedBadge status="warning" size="sm">
                          有未保存更改
                        </AnimatedBadge>
                      )}
                    </div>
                    {!isDirty && saveState === "idle" && (
                      <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                        <Check className="size-3.5" />已保存
                      </span>
                    )}
                  </div>
                )}

                {renderSectionBody(activeSection)}
              </motion.div>
            </AnimatePresence>
          )}
        </div>
        {renderSaveActions()}
      </div>


      <SettingsModals
        diagProbe={diagProbe}
        diagCopied={diagCopied}
        probingClis={probingClis}
        loadCliProbes={loadCliProbes}
        handleCopyDiagnostics={handleCopyDiagnostics}
        setDiagBackend={setDiagBackend}
        vmConfirmOpen={vmConfirmOpen}
        setVmConfirmOpen={setVmConfirmOpen}
        setDraft={setDraft}
      />
    </div>
  );
}
