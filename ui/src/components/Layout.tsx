import { useEffect, useState, type ReactNode } from "react";
import {
  Activity,
  Database,
  FlaskConical,
  FolderGit2,
  GitCompareArrows,
  Languages,
  Layers,
  Moon,
  Play,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from "lucide-react";
import type { HealthResponse } from "../api/types";
import { useI18n, type MessageKey } from "../i18n";
import { shortId } from "../utils/format";

export type NavTab = "overview" | "work" | "evaluations" | "compare" | "assets";

interface LayoutProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  health: HealthResponse | null;
  compareCount: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenQuickRun: () => void;
  children: ReactNode;
}

const NAV_ITEMS: { id: NavTab; labelKey: MessageKey; subtitleKey: MessageKey; icon: typeof FlaskConical }[] = [
  { id: "overview", labelKey: "nav.overview", subtitleKey: "nav.overviewSub", icon: Activity },
  { id: "evaluations", labelKey: "nav.evaluations", subtitleKey: "nav.evaluationsSub", icon: FlaskConical },
  { id: "compare", labelKey: "nav.compare", subtitleKey: "nav.compareSub", icon: GitCompareArrows },
  { id: "assets", labelKey: "nav.assets", subtitleKey: "nav.assetsSub", icon: Layers },
];

export function Layout({
  activeTab,
  onSelectTab,
  health,
  compareCount,
  refreshing,
  onRefresh,
  onOpenQuickRun,
  children,
}: LayoutProps) {
  const { locale, toggleLocale, t } = useI18n();
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light",
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("grounds-ui-theme", theme);
  }, [theme]);

  const workspaceFolder = health?.cwd ? health.cwd.split("/").filter(Boolean).slice(-2).join("/") : "";
  const activeItem = NAV_ITEMS.find(n => n.id === activeTab);

  return (
    <div className="min-h-screen flex g-canvas">
      <aside className="w-64 shrink-0 h-screen sticky top-0 border-r g-sidebar flex flex-col justify-between overflow-y-auto">
        <div>
          <div className="h-14 px-4 flex items-center gap-3 border-b g-divider">
            <div className="h-8 w-8 rounded-xl bg-gradient-to-br from-indigo-600 to-violet-600 flex items-center justify-center shadow-sm shadow-indigo-600/25 shrink-0">
              <span className="text-sm font-bold tracking-tight text-white">G</span>
            </div>
            <div className="min-w-0">
              <div className="text-[14px] font-semibold tracking-tight g-text leading-tight">Grounds</div>
              <div className="text-[11px] g-text-muted leading-tight mt-0.5">{t("brand.subtitle")}</div>
            </div>
          </div>

          <nav className="p-3 space-y-1">
            {NAV_ITEMS.map(item => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectTab(item.id)}
                  className={`w-full flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-all ${
                    active
                      ? "bg-[var(--bg-surface)] text-[var(--accent-text)] border border-[var(--accent-border)] shadow-xs"
                      : "g-text-secondary g-hover border border-transparent"
                  }`}
                >
                  <Icon className={`h-4 w-4 shrink-0 ${active ? "text-[var(--accent)]" : "g-text-muted"}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className={`text-[13px] truncate ${active ? "font-semibold" : "font-medium"}`}>
                        {t(item.labelKey)}
                      </span>
                      {item.id === "compare" && compareCount > 0 && (
                        <span className="rounded-full bg-[var(--accent-soft)] border border-[var(--accent-border)] px-1.5 py-0.2 text-[10px] font-mono font-semibold text-[var(--accent-text)]">
                          {compareCount}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] g-text-muted truncate mt-0.5">{t(item.subtitleKey)}</div>
                  </div>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="p-3 border-t g-divider">
          <div className="rounded-xl g-card p-3 space-y-2.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="inline-flex items-center gap-1.5 g-text-muted font-medium">
                <Database className="h-3.5 w-3.5" />
                {t("sidebar.ledger")}
              </span>
              {health ? (
                <span className="font-mono g-text font-medium" title={health.ledger.database_id}>
                  {shortId(health.ledger.database_id, 7)} · v{health.ledger.schema_version}
                </span>
              ) : (
                <span className="g-text-faint">{t("sidebar.connecting")}</span>
              )}
            </div>

            {health && (
              <div className="flex items-center justify-between text-[11px]">
                <span className="g-text-muted font-medium">{t("sidebar.integrity")}</span>
                {health.integrity.valid ? (
                  <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-semibold">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    {t("sidebar.verified")}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400 font-semibold">
                    <ShieldAlert className="h-3.5 w-3.5" />
                    {t("sidebar.issues", { count: health.integrity.issues.length })}
                  </span>
                )}
              </div>
            )}

            {health && (
              <div className="pt-2 border-t g-divider">
                <div className="text-[10px] font-semibold uppercase tracking-wider g-text-faint mb-1.5">
                  {t("sidebar.runtimes")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {health.runtimes.map(rt => (
                    <span
                      key={rt.backend}
                      title={rt.available ? `${rt.backend} (${rt.isolation ?? "ready"})` : rt.reason ?? "unavailable"}
                      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-mono border ${
                        rt.available
                          ? rt.backend === "host"
                            ? "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30"
                            : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                          : "g-subtle g-text-faint"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          rt.available
                            ? rt.backend === "host"
                              ? "bg-amber-500"
                              : "bg-emerald-500"
                            : "bg-slate-400/50"
                        }`}
                      />
                      {rt.backend}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 shrink-0 border-b g-divider bg-[var(--bg-surface)]/85 backdrop-blur-md px-6 lg:px-8 flex items-center justify-between gap-4 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-[15px] font-semibold g-text tracking-tight shrink-0">
              {activeTab === "work" ? t("nav.workDetail") : activeItem ? t(activeItem.labelKey) : ""}
            </h1>
            {health && (
              <span
                title={health.cwd}
                className="hidden sm:inline-flex items-center gap-1.5 rounded-lg g-subtle border px-2.5 py-1 text-[11px] font-mono g-text-muted truncate max-w-xs lg:max-w-md"
              >
                <FolderGit2 className="h-3.5 w-3.5 shrink-0 g-text-faint" />
                <span className="truncate">{workspaceFolder || health.cwd}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              title={t("header.localSessionTitle")}
              className="hidden md:inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-mono text-emerald-700 dark:text-emerald-300"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              {t("header.localSession")}
            </span>

            {/* Language Switcher (中文 / EN) */}
            <button
              type="button"
              onClick={toggleLocale}
              title={t("header.switchLang")}
              className="inline-flex items-center gap-1.5 rounded-lg g-btn-secondary px-2.5 h-8 text-xs font-medium"
            >
              <Languages className="h-3.5 w-3.5 g-text-muted" />
              <span>{locale === "zh" ? "EN" : "中文"}</span>
            </button>

            <button
              type="button"
              onClick={() => setTheme(prev => (prev === "light" ? "dark" : "light"))}
              title={theme === "light" ? t("header.switchDark") : t("header.switchLight")}
              className="inline-flex items-center justify-center rounded-lg g-btn-secondary h-8 w-8"
            >
              {theme === "light" ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
            </button>

            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              title={t("header.refresh")}
              className="inline-flex items-center gap-1.5 rounded-lg g-btn-secondary px-2.5 h-8 text-xs font-medium disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">{t("header.refresh")}</span>
            </button>

            <button
              type="button"
              onClick={onOpenQuickRun}
              className="inline-flex items-center gap-1.5 rounded-lg g-btn-primary px-3.5 h-8 text-xs font-semibold shadow-xs"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {t("header.quickRun")}
            </button>
          </div>
        </header>

        <main className="flex-1 px-6 lg:px-8 py-7 max-w-[1440px] w-full mx-auto min-w-0">
          {children}
        </main>
      </div>
    </div>
  );
}
