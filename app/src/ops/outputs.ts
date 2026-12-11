import type { Config } from "../config.ts";
import { outputsDir } from "../core/runtime.ts";
import {
  SharedPathError,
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

export type OutputEntry = SharedFileEntry;
export type OutputNode = SharedFileNode;
export type OutputFile = SharedFileContent;
export type OutputRaw = SharedFileRaw;
export { SharedPathError as OutputPathError };

const LABEL = "产出目录";

/** 产出根目录的宿主绝对路径，前端拼完整路径给用户复制。 */
export function outputsRoot(cfg: Config): string {
  return ensureRootDir(outputsDir(cfg));
}

export function listOutputs(cfg: Config, subdir = ""): OutputEntry[] {
  return listDirEntries(outputsDir(cfg), subdir, { label: LABEL });
}

export function listOutputTree(cfg: Config): OutputNode[] {
  return listDirTree(outputsDir(cfg), { label: LABEL });
}

export function readOutput(cfg: Config, rel: string): OutputFile {
  return readSharedFile(outputsDir(cfg), rel, LABEL);
}

/** 图片等二进制产出：原样返回字节，给前端 blob 预览用。 */
export function readOutputRaw(cfg: Config, rel: string): OutputRaw {
  return readSharedRaw(outputsDir(cfg), rel, LABEL);
}
