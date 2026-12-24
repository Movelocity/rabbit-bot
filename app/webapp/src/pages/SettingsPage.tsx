import { NavIcon } from "../components/NavIcon.tsx";
import type { SettingsView } from "../lib/router.ts";
import { SideNav, SideNavGroup, SideNavItem } from "../components/SideNav.tsx";
import { ModelsView } from "./manage/ModelsView.tsx";
import { MemoriesPage } from "./MemoriesPage.tsx";
import { BusinessPage } from "./BusinessPage.tsx";
import { SkillsView } from "./manage/SkillsView.tsx";
import { WorkingMemoryView } from "./manage/WorkingMemoryView.tsx";
import { BotsView } from "./manage/BotsView.tsx";
import { SchedulesView } from "./manage/SchedulesView.tsx";
import { SettingsView as SchedulerSettingsView } from "./manage/SettingsView.tsx";
import { ApprovalsPage } from "./ApprovalsPage.tsx";
import { HostReadLog } from "./approvals/HostReadLog.tsx";
import { HostReadRules } from "./approvals/HostReadRules.tsx";
import { ExecutorsView } from "./manage/ExecutorsView.tsx";
import { PersonaView } from "./manage/PersonaView.tsx";
import { UsersView } from "./manage/UsersView.tsx";
import { TaskStatsView } from "./manage/TaskStatsView.tsx";
import { useEffect, useState } from "react";
import { useApi } from "../lib/api-context.tsx";
import { useRoute } from "../lib/use-route.tsx";
import { CompanionView } from "./manage/CompanionView.tsx";
import { Button } from "../components/ui.tsx";
import { Drawer } from "../components/Drawer.tsx";

const LABELS: Record<SettingsView, string> = {
  models: "引擎与模型路由",
  memories: "长期记忆",
  graph: "业务图谱",
  skills: "技能",
  "work-memory": "工作记忆",
  companion: "Astra 陪伴",
  bots: "机器人管理",
  schedules: "调度与日程",
  settings: "调度开关",
  approvals: "审批兜底",
  reads: "读取白名单",
  executors: "本地编程工具",
  persona: "提示词编辑",
  users: "用户别名",
  "task-stats": "任务统计",
};

const GROUPS: { label: string; views: SettingsView[] }[] = [
  {
    label: "大脑与记忆",
    views: ["models", "memories", "graph", "skills", "work-memory", "companion"],
  },
  {
    label: "接入与安全",
    views: [
      "bots",
      "schedules",
      "settings",
      "approvals",
      "reads",
      "executors",
      "persona",
      "users",
      "task-stats",
    ],
  },
];

export function SettingsPage({
  view,
  bot,
  onViewChange,
  onBotChange,
  onOpenTask,
  onLogout,
  reloadSignal,
}: {
  view: SettingsView;
  bot?: string;
  onViewChange: (view: SettingsView) => void;
  onBotChange: (bot?: string) => void;
  onOpenTask: (taskId: number) => void;
  onLogout: () => void;
  reloadSignal: number;
}) {
  const request = useApi();
  const {navigate} = useRoute();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    request<{companion?:boolean}>("/v1/auth/me")
      .then(me => { if (active) setEnabled(me.companion === true); })
      .catch(() => { if (active) setEnabled(false); });
    return () => { active = false; };
  }, [request, reloadSignal]);
  useEffect(() => {
    if (view === "companion" && enabled === false)
      navigate({tab:"settings",view:"models"},{replace:true});
  }, [view, enabled, navigate]);
  const [rulesDrawerOpen, setRulesDrawerOpen] = useState(false);
  const [rulesReload, setRulesReload] = useState(0);

  if (view === "companion" && !enabled) return null;
  if (view === "memories") {
    return (
      <div className="flex h-full min-h-0 max-[820px]:flex-col">
        <SettingsNav companion={!!enabled} view={view} onViewChange={onViewChange} onLogout={onLogout} />
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-bg">
          <MemoriesPage reloadSignal={reloadSignal} />
        </div>
      </div>
    );
  }

  if (view === "graph") {
    return (
      <div className="flex h-full min-h-0 max-[820px]:flex-col">
        <SettingsNav companion={!!enabled} view={view} onViewChange={onViewChange} onLogout={onLogout} />
        <div className="min-h-0 min-w-0 flex-1 bg-bg">
          <BusinessPage reloadSignal={reloadSignal} />
        </div>
      </div>
    );
  }

  if (view === "approvals") {
    return (
      <div className="flex h-full min-h-0 max-[820px]:flex-col">
        <SettingsNav companion={!!enabled} view={view} onViewChange={onViewChange} onLogout={onLogout} />
        <div className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-bg">
          <ApprovalsPage reloadSignal={reloadSignal} onOpenTask={onOpenTask} embedded />
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 max-[820px]:flex-col">
      <SettingsNav companion={!!enabled} view={view} onViewChange={onViewChange} onLogout={onLogout} />
      <div className={`rb-thin-scroll min-h-0 min-w-0 flex-1 overflow-y-auto bg-bg px-[clamp(14px,3vw,34px)] pb-12 pt-5 max-[820px]:px-3.5 max-[820px]:pb-10 max-[820px]:pt-3 ${view === "models" ? "mx-auto w-full max-w-[980px]" : ""}`}>
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
          <h1 className="rb-display m-0 text-[22px] font-semibold leading-tight">{LABELS[view]}</h1>
          {view === "reads" ? (
            <Button variant="ghost" size="sm" onClick={() => setRulesDrawerOpen(true)}>
              白名单与规则
            </Button>
          ) : null}
        </div>

        {view === "companion" && <CompanionView reloadSignal={reloadSignal} />}
        {view === "models" && <ModelsView reloadSignal={reloadSignal} />}
        {view === "skills" && <SkillsView reloadSignal={reloadSignal} />}
        {view === "work-memory" && <WorkingMemoryView reloadSignal={reloadSignal} />}
        {view === "bots" && (
          <BotsView bot={bot} onOpen={onBotChange} reloadSignal={reloadSignal} />
        )}
        {view === "schedules" && <SchedulesView reloadSignal={reloadSignal} />}
        {view === "settings" && <SchedulerSettingsView reloadSignal={reloadSignal} />}
        {view === "reads" && (
          <>
            <HostReadLog
              onChanged={() => {
                if (rulesDrawerOpen) setRulesReload((n) => n + 1);
              }}
            />
            {rulesDrawerOpen ? (
              <Drawer title="白名单与规则" onClose={() => setRulesDrawerOpen(false)}>
                <HostReadRules reloadSignal={reloadSignal + rulesReload} />
              </Drawer>
            ) : null}
          </>
        )}
        {view === "executors" && <ExecutorsView reloadSignal={reloadSignal} />}
        {view === "persona" && <PersonaView reloadSignal={reloadSignal} />}
        {view === "users" && <UsersView reloadSignal={reloadSignal} />}
        {view === "task-stats" && <TaskStatsView reloadSignal={reloadSignal} />}
      </div>
    </div>
  );
}

function SettingsNav({
  companion,
  view,
  onViewChange,
  onLogout,
}: {
  companion: boolean;
  view: SettingsView;
  onViewChange: (view: SettingsView) => void;
  onLogout: () => void;
}) {
  return (
    <SideNav ariaLabel="设置范围">
      {GROUPS.map((group) => (
        <SideNavGroup key={group.label} label={group.label}>
          {group.views.filter(item => item !== "companion" || companion).map((item) => (
            <SideNavItem
              key={item}
              active={view === item}
              onClick={() => onViewChange(item)}
              icon={<NavIcon name={item} />}
              label={LABELS[item]}
            />
          ))}
        </SideNavGroup>
      ))}
      <div className="mt-auto border-t border-border pt-2.5 max-[820px]:ml-auto max-[820px]:mt-0 max-[820px]:border-t-0 max-[820px]:pt-0">
        <button
          type="button"
          onClick={onLogout}
          className="flex w-full items-center gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] text-danger transition hover:bg-danger/10 max-[820px]:w-auto max-[820px]:whitespace-nowrap"
        >
          <svg
            viewBox="0 0 18 18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-3.5 flex-none"
            aria-hidden="true"
          >
            <path d="M6.8 15.2H4.2a1.5 1.5 0 0 1-1.5-1.5V4.3a1.5 1.5 0 0 1 1.5-1.5h2.6M11.6 12.2 15 9l-3.4-3.2M14.8 9H7.2" />
          </svg>
          退出登录
        </button>
      </div>
    </SideNav>
  );
}
