export const TABS = [
  "overview",
  "chat",
  "work",
  "obs",
  "settings",
] as const;
export type Tab = (typeof TABS)[number];

export const OBS_VIEWS = ["usage", "logs"] as const;
export type ObsView = (typeof OBS_VIEWS)[number];

export const SETTINGS_VIEWS = [
  "models",
  "memories",
  "graph",
  "skills",
  "work-memory",
  "companion",
  "bots",
  "schedules",
  "settings",
  "approvals",
  "reads",
  "executors",
  "persona",
  "users",
  "task-stats",
] as const;
export type SettingsView = (typeof SETTINGS_VIEWS)[number];

export type WorkView = "tasks" | "outputs" | "issues" | "project";

export type Route =
  | { tab: "overview" }
  | { tab: "chat" }
  | { tab: "work"; view: WorkView; slug?: string; path?: string; task?: number }
  | { tab: "obs"; view: ObsView }
  | { tab: "settings"; view: SettingsView; bot?: string; id?: number };

const LEGACY_SETTINGS_TABS = new Set<string>([
  "users",
  "persona",
  "schedules",
  "task-stats",
  "skills",
]);

const SETTINGS_VIEW_SET = new Set<string>(SETTINGS_VIEWS);

function positiveInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const n = Number(text);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function isSettingsView(value: string | null): value is SettingsView {
  return value !== null && SETTINGS_VIEW_SET.has(value);
}

function projectSlugFromScope(scope: string | null): string | undefined {
  if (scope && scope.startsWith("project:")) {
    const slug = scope.slice("project:".length);
    return slug.trim() || undefined;
  }
  return undefined;
}

function parseWork(
  params: URLSearchParams,
  view: string | null,
  scope: string | null,
  path: string | null,
): Route {
  let workView: WorkView = "tasks";
  let slug: string | undefined;
  let outputPath: string | undefined;
  let task: number | undefined;

  if (scope !== null) {
    if (scope === "outputs" || scope === "issues") {
      workView = scope;
      outputPath = path ?? undefined;
    } else if (scope.startsWith("project:")) {
      const scopedSlug = projectSlugFromScope(scope);
      if (scopedSlug) {
        workView = "project";
        slug = scopedSlug;
      }
    } else if (scope.startsWith("task:")) {
      const scopedTask = positiveInt(scope.slice("task:".length));
      if (scopedTask !== undefined) {
        task = scopedTask;
        const fromSlug = projectSlugFromScope(params.get("from"));
        if (fromSlug) {
          workView = "project";
          slug = fromSlug;
        }
      }
    }
  } else if (view === "outputs" || view === "issues") {
    workView = view;
    outputPath = path ?? undefined;
  } else if (view === "project") {
    const scopedSlug = params.get("slug");
    if (scopedSlug && scopedSlug.trim()) {
      workView = "project";
      slug = scopedSlug;
    }
  }

  if (workView !== "outputs" && workView !== "issues") {
    task = task ?? positiveInt(params.get("task"));
  }

  if (workView === "outputs" || workView === "issues") {
    return outputPath
      ? { tab: "work", view: workView, path: outputPath }
      : { tab: "work", view: workView };
  }
  if (workView === "project" && slug) {
    return task !== undefined
      ? { tab: "work", view: workView, slug, task }
      : { tab: "work", view: workView, slug };
  }
  return task !== undefined
    ? { tab: "work", view: "tasks", task }
    : { tab: "work", view: "tasks" };
}

export function parseRoute(search: string): Route {
  const params = new URLSearchParams(search);
  const tab = params.get("tab");
  const view = params.get("view");
  const scope = params.get("scope");
  const path = params.get("path");

  if (tab === "usage") return { tab: "obs", view: "usage" };
  if (tab === "obs") {
    return { tab: "obs", view: view === "logs" ? "logs" : "usage" };
  }

  if (tab !== null && LEGACY_SETTINGS_TABS.has(tab)) {
    return { tab: "settings", view: tab as SettingsView };
  }

  if (tab === "business" || (tab === "manage" && view === "business")) {
    return { tab: "settings", view: "graph" };
  }

  if (tab === "tasks" || tab === "plans" || tab === "projects") {
    return { tab: "work", view: "tasks" };
  }

  if (tab === "outputs" || tab === "issues") {
    return path
      ? { tab: "work", view: tab, path }
      : { tab: "work", view: tab };
  }

  if (tab === "work") {
    return parseWork(params, view, scope, path);
  }

  if (tab === "approvals") {
    const isReads = scope === "log" || scope === "rules" || (scope === null && view === "reads");
    if (isReads) return { tab: "settings", view: "reads" };
    const id = positiveInt(params.get("id"));
    return id !== undefined
      ? { tab: "settings", view: "approvals", id }
      : { tab: "settings", view: "approvals" };
  }

  if (tab === "memories") {
    return { tab: "settings", view: view === "graph" ? "graph" : "memories" };
  }

  if (tab === "manage") {
    if (view === "usage" || view === null) return { tab: "obs", view: "usage" };
    if (view === "llm-logs") return { tab: "obs", view: "logs" };
    if (view === "feishu") return { tab: "settings", view: "bots", bot: "feishu" };
    const sv = isSettingsView(view) ? view : "models";
    if (sv === "bots") {
      const bot = params.get("bot")?.trim();
      return bot ? { tab: "settings", view: "bots", bot } : { tab: "settings", view: "bots" };
    }
    return { tab: "settings", view: sv };
  }

  if (tab === "settings") {
    const sv = isSettingsView(view) ? view : "models";
    if (sv === "bots") {
      const bot = params.get("bot")?.trim();
      return bot ? { tab: "settings", view: "bots", bot } : { tab: "settings", view: "bots" };
    }
    if (sv === "approvals") {
      const id = positiveInt(params.get("id"));
      return id !== undefined
        ? { tab: "settings", view: "approvals", id }
        : { tab: "settings", view: "approvals" };
    }
    return { tab: "settings", view: sv };
  }

  if (tab === "chat") return { tab: "chat" };
  return { tab: "overview" };
}

export function formatRoute(route: Route): string {
  const params = new URLSearchParams();
  params.set("tab", route.tab);

  switch (route.tab) {
    case "work": {
      params.set("view", route.view);
      if (route.view === "project" && route.slug) params.set("slug", route.slug);
      if ((route.view === "outputs" || route.view === "issues") && route.path) params.set("path", route.path);
      if (
        route.view !== "outputs" &&
        route.view !== "issues" &&
        route.task !== undefined &&
        Number.isInteger(route.task) &&
        route.task > 0
      ) {
        params.set("task", String(route.task));
      }
      break;
    }
    case "obs":
      params.set("view", route.view);
      break;
    case "settings":
      params.set("view", route.view);
      if (route.view === "bots" && route.bot) params.set("bot", route.bot);
      if (
        route.view === "approvals" &&
        route.id !== undefined &&
        Number.isInteger(route.id) &&
        route.id > 0
      ) {
        params.set("id", String(route.id));
      }
      break;
    default:
      break;
  }

  return `?${params.toString()}`;
}

export function sameRoute(a: Route, b: Route): boolean {
  if (a.tab !== b.tab) return false;
  switch (a.tab) {
    case "work": {
      const other = b as Extract<Route, { tab: "work" }>;
      return (
        a.view === other.view &&
        a.slug === other.slug &&
        a.path === other.path &&
        a.task === other.task
      );
    }
    case "obs": {
      const other = b as Extract<Route, { tab: "obs" }>;
      return a.view === other.view;
    }
    case "settings": {
      const other = b as Extract<Route, { tab: "settings" }>;
      return a.view === other.view && a.bot === other.bot && a.id === other.id;
    }
    default:
      return true;
  }
}
