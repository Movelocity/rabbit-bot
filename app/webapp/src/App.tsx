import { useCallback, useEffect, useState } from "react";
import { ApiProvider } from "./lib/api-context.tsx";
import {
  ApiError,
  checkHealth,
  clearStoredToken,
  logoutWeb,
  readStoredToken,
  storeToken,
  verifyToken,
} from "./lib/api.ts";
import { friendlyError } from "./lib/format.ts";
import { applyTheme, readStoredTheme, storeTheme, systemTheme, type ThemeMode } from "./lib/theme.ts";
import { RouteProvider, useRoute } from "./lib/use-route.tsx";
import type { Route, Tab } from "./lib/router.ts";
import { cx } from "./lib/cx.ts";
import { SchedulerTickStatus } from "./components/SchedulerTickStatus.tsx";
import { FeishuStatus } from "./components/FeishuStatus.tsx";
import { ApiStatus } from "./components/ApiStatus.tsx";
import { ProfileSwitcher } from "./components/ProfileSwitcher.tsx";
import { LoginPage } from "./pages/LoginPage.tsx";
import { OverviewPage } from "./pages/OverviewPage.tsx";
import { ChatPage } from "./pages/ChatPage.tsx";
import { WorkPage } from "./pages/WorkPage.tsx";
import { ObsPage } from "./pages/ObsPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";

type AuthState = "checking" | "authed" | "login";
type Health = "checking" | "ok" | "bad";

const ICON_URL = `${import.meta.env.BASE_URL}logo.png`;

const TAB_ITEMS: { tab: Tab; label: string }[] = [
  { tab: "overview", label: "概览" },
  { tab: "chat", label: "会话" },
  { tab: "work", label: "工作台" },
  { tab: "obs", label: "观测" },
  { tab: "settings", label: "设置" },
];

export default function App() {
  return (
    <RouteProvider>
      <AppShell />
    </RouteProvider>
  );
}

function tabRoute(tab: Tab, current: Route): Route {
  switch (tab) {
    case "overview":
      return { tab: "overview" };
    case "chat":
      return { tab: "chat" };
    case "work":
      return { tab: "work", view: "tasks" };
    case "obs":
      return {
        tab: "obs",
        view: current.tab === "obs" ? current.view : "usage",
      };
    case "settings":
      return {
        tab: "settings",
        view: current.tab === "settings" ? current.view : "models",
      };
  }
}

function AppShell() {
  const [storedToken] = useState(() => readStoredToken());
  const [token, setToken] = useState(storedToken);
  const [auth, setAuth] = useState<AuthState>(storedToken ? "checking" : "login");
  const [loginError, setLoginError] = useState("");
  const [health, setHealth] = useState<Health>("checking");
  const [currentPool, setCurrentPool] = useState<string | null>(null);
  const [reloadSignal, setReloadSignal] = useState(0);
  const [theme, setTheme] = useState<ThemeMode>(() => readStoredTheme() ?? systemTheme());
  const { route, navigate } = useRoute();
  const tab = route.tab;

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (!storedToken) return;
    let cancelled = false;
    verifyToken(storedToken)
      .then(() => {
        if (!cancelled) setAuth("authed");
      })
      .catch((e) => {
        if (cancelled) return;
        setToken("");
        setLoginError(
          e instanceof ApiError && e.status === 401
            ? "登录已失效，请重新登录"
            : `连接失败：${friendlyError(e)}`,
        );
        setAuth("login");
      });
    return () => {
      cancelled = true;
    };
  }, [storedToken]);

  useEffect(() => {
    let alive = true;
    const run = async () => {
      const ok = await checkHealth();
      if (alive) setHealth(ok ? "ok" : "bad");
    };
    void run();
    const id = window.setInterval(run, 10000);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);

  const handleUnauthorized = useCallback(() => {
    clearStoredToken();
    setToken("");
    setAuth("login");
    setLoginError("登录已失效，请重新登录");
    setCurrentPool(null);
  }, []);

  const handleAuthed = useCallback((raw: string) => {
    setToken(raw);
    storeToken(raw);
    setLoginError("");
    setAuth("authed");
  }, []);

  const handleLogout = useCallback(() => {
    void logoutWeb(token);
    clearStoredToken();
    setToken("");
    setAuth("login");
    setLoginError("");
    setCurrentPool(null);
  }, [token]);

  const toggleTheme = () => {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    setTheme(next);
    storeTheme(next);
  };

  if (auth === "checking") {
    return (
      <div className="grid min-h-full place-items-center p-6 text-sm text-muted">连接中…</div>
    );
  }

  if (auth === "login") {
    return <LoginPage key={loginError} initialError={loginError} onAuthed={handleAuthed} />;
  }

  const openTask = (id: number) => {
    navigate({ tab: "work", view: "tasks", task: id });
  };

  return (
    <ApiProvider token={token} onUnauthorized={handleUnauthorized}>
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-bg text-text">
        <header className="z-30 grid h-[58px] w-full min-w-0 flex-none grid-cols-[1fr_auto_1fr] items-center gap-3 border-b border-border bg-surface/85 px-4 backdrop-blur-md max-md:flex max-md:h-auto max-md:flex-wrap max-md:gap-2 max-md:px-3 max-md:py-2">
          <button
            type="button"
            onClick={() => navigate({ tab: "overview" })}
            className="flex flex-none items-center gap-2 justify-self-start text-[15px] font-semibold tracking-tight text-text"
          >
            <img src={ICON_URL} alt="" className="size-7 flex-none rounded-[8px]" />
            <span className="max-[480px]:hidden">rabbit</span>
          </button>

          <nav
            className="flex min-w-0 items-center justify-self-center gap-0.5 rounded-[10px] bg-surface2 p-[3px] max-md:order-3 max-md:w-full max-md:justify-center max-md:overflow-x-auto"
            aria-label="主导航"
          >
            {TAB_ITEMS.map(({ tab: item, label }) => {
              const active = tab === item;
              return (
                <button
                  key={item}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => navigate(tabRoute(item, route))}
                  className={cx(
                    "whitespace-nowrap rounded-[7px] px-3 py-1.5 text-[13px] transition",
                    active
                      ? "bg-surface font-semibold text-text shadow-xs ring-1 ring-border"
                      : "text-faint hover:text-muted",
                  )}
                >
                  {label}
                </button>
              );
            })}
          </nav>

          <div className="ml-auto flex min-w-0 flex-none items-center justify-self-end gap-1.5">
            <div className="max-[1380px]:hidden">
              <SchedulerTickStatus />
            </div>
            <div className="max-lg:hidden">
              <FeishuStatus onOpen={() => navigate({ tab: "settings", view: "bots", bot: "feishu" })} />
            </div>
            <div className="max-[1380px]:hidden">
              <ApiStatus health={health} />
            </div>
            <ProfileSwitcher />
            <button
              type="button"
              title="刷新当前页"
              aria-label="刷新当前页"
              onClick={() => setReloadSignal((n) => n + 1)}
              className="grid size-[30px] flex-none place-items-center rounded-[9px] border border-border bg-surface text-muted transition hover:border-line-strong hover:bg-surface2 hover:text-text"
            >
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="size-3.5">
                <path
                  d="M20.5 7.5V12h-4.5M3.5 16.5V12H8"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                <path
                  d="M5.6 9.5A7.2 7.2 0 0 1 18.2 7M18.4 14.5A7.2 7.2 0 0 1 5.8 17"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
              </svg>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              className="grid size-[30px] flex-none place-items-center rounded-[9px] border border-border bg-surface text-muted transition hover:border-line-strong hover:bg-surface2 hover:text-text"
            >
              {theme === "dark" ? (
                <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="size-[15px]">
                  <circle cx="9" cy="9" r="3.4" />
                  <path d="M9 1.6v1.8M9 14.6v1.8M1.6 9h1.8M14.6 9h1.8M3.9 3.9l1.3 1.3M12.8 12.8l1.3 1.3M14.1 3.9l-1.3 1.3M5.2 12.8l-1.3 1.3" />
                </svg>
              ) : (
                <svg viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className="size-[15px]">
                  <path d="M14.6 10.9A6.2 6.2 0 0 1 7.1 3.4a6.4 6.4 0 1 0 7.5 7.5z" />
                </svg>
              )}
            </button>
            <button
              type="button"
              onClick={() => navigate({ tab: "settings", view: "models" })}
              title="设置与账号"
              aria-label="打开设置"
              className="grid size-[30px] flex-none place-items-center rounded-full border border-border bg-accent-soft text-accent-ink transition hover:border-line-strong hover:bg-accent/20"
            >
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4"
                aria-hidden="true"
              >
                <circle cx="10" cy="6.8" r="3.1" />
                <path d="M4.2 16.5c.9-2.6 3.1-4 5.8-4s4.9 1.4 5.8 4" />
              </svg>
            </button>
          </div>
        </header>

        <main className="min-h-0 flex-1 overflow-hidden">
          {tab === "overview" && <OverviewPage reloadSignal={reloadSignal} />}
          {tab === "chat" && (
            <ChatPage
              currentPool={currentPool}
              onCurrentPoolChange={setCurrentPool}
              reloadSignal={reloadSignal}
              onOpenTask={openTask}
            />
          )}
          {tab === "work" && <WorkPage reloadSignal={reloadSignal} />}
          {tab === "obs" && (
            <ObsPage
              view={route.tab === "obs" ? route.view : "usage"}
              onViewChange={(view) => navigate({ tab: "obs", view })}
              reloadSignal={reloadSignal}
            />
          )}
          {tab === "settings" && (
            <SettingsPage
              view={route.tab === "settings" ? route.view : "models"}
              bot={route.tab === "settings" ? route.bot : undefined}
              onViewChange={(view) => navigate({ tab: "settings", view })}
              onBotChange={(bot) => navigate({ tab: "settings", view: "bots", bot })}
              onOpenTask={openTask}
              onLogout={handleLogout}
              reloadSignal={reloadSignal}
            />
          )}
        </main>
      </div>
    </ApiProvider>
  );
}
