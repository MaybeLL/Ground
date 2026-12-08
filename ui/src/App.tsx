import { useCallback, useEffect, useState } from "react";
import { api, ApiClientError } from "./api/client";
import type {
  AssetsResponse,
  BatchOverviewItem,
  ExperimentPlanView,
  HealthResponse,
  OverviewResponse,
  WorkListItem,
} from "./api/types";
import { Layout, type NavTab } from "./components/Layout";
import { QuickRunDrawer } from "./components/QuickRunDrawer";
import { useI18n } from "./i18n";
import { AssetsPage } from "./pages/AssetsPage";
import { ComparePage } from "./pages/ComparePage";
import { EvaluationsPage } from "./pages/EvaluationsPage";
import { OverviewPage } from "./pages/OverviewPage";
import { WorkDetailPage } from "./pages/WorkDetailPage";

function readInitialUrlState(): {
  tab: NavTab;
  batchIds: string[];
  workId: string | null;
  runId: string | null;
} {
  const params = new URLSearchParams(window.location.search);
  const rawTab = params.get("tab");
  const batchIds = (params.get("batches") ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  const workId = params.get("workId");
  const runId = params.get("runId");
  const validTabs: NavTab[] = ["overview", "work", "evaluations", "compare", "assets"];
  const tab: NavTab = validTabs.includes(rawTab as NavTab)
    ? (rawTab as NavTab)
    : runId || workId
      ? "work"
      : batchIds.length >= 2
        ? "compare"
        : "overview";
  return { tab, batchIds, workId, runId };
}

export function App() {
  const { t } = useI18n();
  const initial = readInitialUrlState();
  const [activeTab, setActiveTab] = useState<NavTab>(initial.tab);
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>(initial.batchIds);
  const [selectedWorkId, setSelectedWorkId] = useState<string | null>(initial.workId);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(initial.runId);

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [works, setWorks] = useState<readonly WorkListItem[]>([]);
  const [assets, setAssets] = useState<AssetsResponse | null>(null);
  const [batches, setBatches] = useState<readonly BatchOverviewItem[]>([]);
  const [experiments, setExperiments] = useState<readonly ExperimentPlanView[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [quickRunOpen, setQuickRunOpen] = useState(false);

  const syncUrl = useCallback(
    (tab: NavTab, ids: readonly string[], workId: string | null, runId: string | null) => {
      const params = new URLSearchParams();
      params.set("tab", tab);
      if (ids.length > 0) params.set("batches", ids.join(","));
      if (tab === "work") {
        if (workId) params.set("workId", workId);
        if (runId) params.set("runId", runId);
      }
      const nextUrl = `${window.location.pathname}?${params.toString()}`;
      window.history.replaceState(null, "", nextUrl);
    },
    [],
  );

  const loadAll = useCallback(async () => {
    setRefreshing(true);
    setGlobalError(null);
    try {
      const [h, ov, ws, as, bs, ex] = await Promise.all([
        api.health(),
        api.overview(40),
        api.listWorks(),
        api.assets(),
        api.listBatches(),
        api.listExperiments(),
      ]);
      setHealth(h);
      setOverview(ov);
      setWorks(ws);
      setAssets(as);
      setBatches(bs);
      setExperiments(ex.experiments);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        setGlobalError(t("app.unauthorized"));
      } else {
        setGlobalError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSelectTab = (tab: NavTab) => {
    setActiveTab(tab);
    syncUrl(tab, selectedBatchIds, selectedWorkId, selectedRunId);
  };

  const handleChangeSelectedBatches = (ids: readonly string[]) => {
    const next = [...ids];
    setSelectedBatchIds(next);
    syncUrl(activeTab, next, selectedWorkId, selectedRunId);
  };

  const handleToggleBatchSelect = (batchId: string) => {
    const next = selectedBatchIds.includes(batchId)
      ? selectedBatchIds.filter(id => id !== batchId)
      : [...selectedBatchIds, batchId];
    setSelectedBatchIds(next);
    syncUrl(activeTab, next, selectedWorkId, selectedRunId);
  };

  const handleOpenCompare = (ids: readonly string[]) => {
    const next = [...ids];
    setSelectedBatchIds(next);
    setActiveTab("compare");
    syncUrl("compare", next, selectedWorkId, selectedRunId);
  };

  const handleOpenRun = (workId: string | null, runId: string) => {
    setSelectedWorkId(workId);
    setSelectedRunId(runId);
    setActiveTab("work");
    syncUrl("work", selectedBatchIds, workId, runId);
  };

  return (
    <Layout
      activeTab={activeTab === "work" ? "overview" : activeTab}
      onSelectTab={handleSelectTab}
      health={health}
      compareCount={selectedBatchIds.length}
      refreshing={refreshing}
      onRefresh={() => void loadAll()}
      onOpenQuickRun={() => setQuickRunOpen(true)}
    >
      {globalError && (
        <div className="mb-5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-200">
          {globalError}
        </div>
      )}

      {activeTab === "overview" && (
        <OverviewPage
          overview={overview}
          works={works}
          onOpenQuickRun={() => setQuickRunOpen(true)}
          onOpenEvaluations={() => handleSelectTab("evaluations")}
          onOpenAssets={() => handleSelectTab("assets")}
          onOpenCompare={handleOpenCompare}
          onOpenRun={handleOpenRun}
        />
      )}

      {activeTab === "work" && (
        <WorkDetailPage
          workId={selectedWorkId}
          runId={selectedRunId}
          onSelectRun={handleOpenRun}
          onBack={() => handleSelectTab("overview")}
          onDataChanged={loadAll}
        />
      )}

      {activeTab === "evaluations" && (
        <EvaluationsPage
          batches={batches}
          assets={assets}
          experiments={experiments}
          selectedBatchIds={selectedBatchIds}
          onToggleBatchSelect={handleToggleBatchSelect}
          onClearBatchSelect={() => handleChangeSelectedBatches([])}
          onOpenCompare={handleOpenCompare}
          onDataChanged={loadAll}
        />
      )}

      {activeTab === "compare" && (
        <ComparePage
          batches={batches}
          selectedBatchIds={selectedBatchIds}
          onChangeSelectedBatches={handleChangeSelectedBatches}
        />
      )}

      {activeTab === "assets" && <AssetsPage assets={assets} health={health} onDataChanged={loadAll} />}

      <QuickRunDrawer
        open={quickRunOpen}
        assets={assets}
        onClose={() => setQuickRunOpen(false)}
        onCompleted={(workId, runId) => {
          void loadAll();
          handleOpenRun(workId, runId);
        }}
      />
    </Layout>
  );
}
