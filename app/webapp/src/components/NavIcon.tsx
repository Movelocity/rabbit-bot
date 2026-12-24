import type { SettingsView, Tab } from "../lib/router.ts";

const paths: Record<Tab | SettingsView, string> = {
  overview: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  chat: "M21 12a9 9 0 0 1-13 8l-5 1 1-5a9 9 0 1 1 17-4Z M8 10h8 M8 14h5",
  work: "M3 7h18v13H3z M8 7V4h8v3 M3 12h18 M12 11v3",
  obs: "M2 12h5l3-8 4 16 3-8h5",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4 M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0 M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0",
  models: "M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  memories: "M5 3h14v18l-7-5-7 5z",
  graph: "M9 3h6v6H9z M3 16h6v5H3z M15 16h6v5h-6z M12 9v4M6 16v-3h12v3",
  skills: "M10 3Q11 12 19 12Q11 13 10 21Q9 13 2 12Q9 11 10 3Z M19 2v6m-3-3h6",
  "work-memory": "m2 8 10-5 10 5-10 5z M2 12l10 5 10-5 M2 16l10 5 10-5",
  companion: "M12 21 4 13C-2 6 7 0 12 7C17 0 26 6 20 13Z",
  bots: "M4 7h16v13H4z M12 3v4M9 12v2m6-2v2M2 12v3m20-3v3",
  schedules: "M3 5h18v16H3z M3 10h18M8 3v4m8-4v4M8 15h3",
  approvals: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5z M8 12l3 3 5-6",
  reads: "M2 12Q12-3 22 12Q12 27 2 12Z M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0",
  executors: "M2 4h20v16H2z M6 9l3 3-3 3m6 0h5",
  persona: "M5 3h14v18H5z M9 8h6m-6 4h6m-6 4h3",
  users: "M4 21a8 7 0 0 1 16 0M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0",
  "task-stats": "M4 20V10m8 10V4m8 16v-7",
};

export function NavIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="size-4 shrink-0">
      <path d={paths[name]} />
    </svg>
  );
}
