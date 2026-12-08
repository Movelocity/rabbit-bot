import { Page, Segmented } from "../components/ui.tsx";
import type { ObsView } from "../lib/router.ts";
import { UsageView } from "./manage/UsageView.tsx";
import { LlmLogsView } from "./manage/LlmLogsView.tsx";

export function ObsPage({
  view,
  onViewChange,
  reloadSignal,
}: {
  view: ObsView;
  onViewChange: (view: ObsView) => void;
  reloadSignal: number;
}) {
  return (
    <Page>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[15px] border border-border bg-surface px-4.5 py-3 shadow-[var(--rb-shadow)]">
        <h1 className="rb-display m-0 text-[21px] font-semibold leading-tight">观测</h1>
        <Segmented
          value={view}
          onChange={onViewChange}
          label="观测视图"
          options={[
            { value: "usage", label: "用量看板" },
            { value: "logs", label: "模型日志" },
          ]}
        />
      </div>

      {view === "usage" ? (
        <UsageView reloadSignal={reloadSignal} onOpenLogs={() => onViewChange("logs")} />
      ) : (
        <LlmLogsView reloadSignal={reloadSignal} />
      )}
    </Page>
  );
}
