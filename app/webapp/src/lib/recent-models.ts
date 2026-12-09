export interface RecentModelEntry {
  provider: string;
  model: string;
  name?: string;
  switchedAt: number;
}

const STORAGE_KEY = "rabbit-bot.recent-models";
const MAX_RECENT = 8;

export function readRecentModels(): RecentModelEntry[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is RecentModelEntry =>
        Boolean(item) &&
        typeof item.provider === "string" &&
        typeof item.model === "string" &&
        typeof item.switchedAt === "number",
    );
  } catch {
    return [];
  }
}

export function recordRecentModel(entry: {
  provider: string;
  model: string;
  name?: string;
}): RecentModelEntry[] {
  const provider = entry.provider.trim();
  const model = entry.model.trim();
  if (!provider || !model) return readRecentModels();

  const next: RecentModelEntry[] = [
    {
      provider,
      model,
      ...(entry.name && entry.name !== model ? { name: entry.name } : {}),
      switchedAt: Date.now(),
    },
    ...readRecentModels().filter(
      (item) => !(item.provider === provider && item.model === model),
    ),
  ].slice(0, MAX_RECENT);

  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota errors */
  }
  return next;
}

export function clearRecentModels(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
}
