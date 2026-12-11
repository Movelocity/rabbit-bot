import type { Config } from "../config.ts";
import { issuesDir } from "../core/runtime.ts";
import {
  ensureRootDir,
  listDirEntries,
  listDirTree,
  readSharedFile,
  readSharedRaw,
  type SharedFileContent,
  type SharedFileEntry,
  type SharedFileNode,
  type SharedFileRaw,
} from "./shared-files.ts";

const LABEL = "问题记录目录";

/** 外部 Agent 记录目录的宿主绝对路径，前端拼完整路径给用户复制。 */
export function issuesRoot(cfg: Config): string {
  return ensureRootDir(issuesDir(cfg));
}

export function listIssues(cfg: Config, subdir = ""): SharedFileEntry[] {
  return listDirEntries(issuesDir(cfg), subdir, { extractMdTitle: true, label: LABEL });
}

export function listIssueTree(cfg: Config): SharedFileNode[] {
  return listDirTree(issuesDir(cfg), { extractMdTitle: true, label: LABEL });
}

export function readIssue(cfg: Config, rel: string): SharedFileContent {
  return readSharedFile(issuesDir(cfg), rel, LABEL);
}

export function readIssueRaw(cfg: Config, rel: string): SharedFileRaw {
  return readSharedRaw(issuesDir(cfg), rel, LABEL);
}
