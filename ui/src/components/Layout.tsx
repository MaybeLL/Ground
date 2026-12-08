import type { ReactNode } from "react";
import {
  Activity,
  Database,
  FlaskConical,
  GitCompareArrows,
  Layers,
  Play,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
} from "lucide-react";
import type { HealthResponse } from "../api/types";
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

const NAV_ITEMS: { id: NavTab; label: string; subtitle: string; icon: typeof FlaskConical }[] = [
  { id: "overview", label: "Overview", subtitle: "Containers · Works · Reviews", icon: Activity },
  { id: "evaluations", label: "Evaluations", subtitle: "Suites · Plans · Batches", icon: FlaskConical },
  { id: "compare", label: "Compare Lab", subtitle: "Quality · Latency · Tokens", icon: GitCompareArrows },
  { id: "assets", label: "Assets & Runtime", subtitle: "Env · Agents · Graders", icon: Layers },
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
  return (
    <div className="min-h-screen flex bg-slate-950 text-slate-100">
      {/* Left Navigation Rail */}
      <aside className="w-60 shrink-0 border-r border-slate-800/80 bg-slate-950/95 flex flex-col">
        <div className="h-14 px-4 flex items-center gap-2.5 border-b border-slate-800/80">
          <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-indigo-500 to-cyan-500 flex items-center justify-center shadow-sm shadow-indigo-500/30">
            <span className="text-xs font-black tracking-tight text-white">G</span>
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight text-slate-100 leading-none">Grounds</div>
            <div className="text-[11px] text-slate-400 mt-0.5 truncate">Local Workbench</div>
          </div>
        </div>

        <nav className="p-2.5 space-y-1 flex-1">
          {NAV_ITEMS.map(item => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`w-full flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors ${
                  active
                    ? "bg-indigo-500/15 text-indigo-200 border border-indigo-500/30"
                    : "text-slate-300 hover:bg-slate-900 hover:text-slate-100 border border-transparent"
                }`}
              >
                <Icon className={`h-4 w-4 shrink-0 ${active ? "text-indigo-400" : "text-slate-400"}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold truncate">{item.label}</span>
                    {item.id === "compare" && compareCount > 0 && (
                      <span className="rounded-full bg-indigo-500/25 border border-indigo-400/30 px-1.5 py-0.2 text-[10px] font-mono font-semibold text-indigo-200">
                        {compareCount}
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-slate-500 truncate mt-0.5">{item.subtitle}</div>
                </div>
              </button>
            );
          })}
        </nav>

        {/* Bottom Local Runtime & Ledger Diagnostics Strip */}
        <div className="p-3 border-t border-slate-800/80 space-y-2.5 bg-slate-900/30">
          <div className="flex items-center justify-between text-[11px]">
            <span className="inline-flex items-center gap-1.5 text-slate-400">
              <Database className="h-3.5 w-3.5 text-slate-500" />
              Ledger
            </span>
            {health ? (
              <span className="font-mono text-slate-300" title={health.ledger.database_id}>
                {shortId(health.ledger.database_id, 8)} · v{health.ledger.schema_version}
              </span>
            ) : (
              <span className="text-slate-500">connecting…</span>
            )}
          </div>

          {health && (
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-400">Integrity</span>
              {health.integrity.valid ? (
                <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Verified
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-rose-400 font-medium">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  {health.integrity.issues.length} issue(s)
                </span>
              )}
            </div>
          )}

          {health && (
            <div className="pt-1 border-t border-slate-800/70">
              <div className="text-[10px] uppercase tracking-wider text-slate-500 mb-1.5">Local Runtimes</div>
              <div className="flex flex-wrap gap-1">
                {health.runtimes.map(rt => (
                  <span
                    key={rt.backend}
                    title={rt.available ? `${rt.backend} (${rt.isolation ?? "ready"})` : rt.reason ?? "unavailable"}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-mono border ${
                      rt.available
                        ? rt.backend === "host"
                          ? "bg-amber-500/10 text-amber-300 border-amber-500/30"
                          : "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
                        : "bg-slate-900 text-slate-500 border-slate-800"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        rt.available
                          ? rt.backend === "host"
                            ? "bg-amber-400"
                            : "bg-emerald-400"
                          : "bg-slate-600"
                      }`}
                    />
                    {rt.backend}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 shrink-0 border-b border-slate-800/80 bg-slate-950/80 backdrop-blur px-6 flex items-center justify-between gap-4 sticky top-0 z-20">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-sm font-semibold text-slate-100 truncate">
              {activeTab === "work" ? "Work & Run Detail" : NAV_ITEMS.find(n => n.id === activeTab)?.label}
            </h1>
            {health && (
              <span className="hidden md:inline-flex items-center rounded-md bg-slate-900 border border-slate-800 px-2 py-0.5 text-[11px] font-mono text-slate-400 truncate max-w-md">
                {health.cwd}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-mono text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              127.0.0.1 · Local Session
            </span>
            <button
              type="button"
              onClick={onOpenQuickRun}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 px-3 py-1.5 text-xs font-semibold text-white transition-colors shadow-sm shadow-indigo-500/20"
            >
              <Play className="h-3.5 w-3.5" />
              Quick Run
            </button>
            <button
              type="button"
              onClick={onRefresh}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900 hover:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-[1600px] w-full mx-auto">{children}</main>
      </div>
    </div>
  );
}
