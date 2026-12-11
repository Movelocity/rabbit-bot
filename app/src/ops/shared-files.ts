import fs from "node:fs";
import path from "node:path";
import { isInside } from "../core/platform.ts";

export interface SharedFileEntry {
  path: string;
  name: string;
  kind: "file" | "dir";
  bytes?: number;
  mtime?: number;
  title?: string;
}

export interface SharedFileNode {
  path: string;
  name: string;
  kind: "file" | "dir";
  bytes?: number;
  mtime?: number;
  title?: string;
  children?: SharedFileNode[];
}

export interface SharedFileContent {
  path: string;
  name: string;
  ext: string;
  bytes: number;
  mtime: number;
  binary: boolean;
  truncated: boolean;
  content: string;
}

export interface SharedFileRaw {
  name: string;
  mime: string;
  bytes: number;
  buffer: Buffer;
}

export interface TreeOptions {
  extractMdTitle?: boolean;
  label?: string;
}

const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_RAW_BYTES = 32 * 1024 * 1024;
const MAX_TITLE_SCAN_BYTES = 4096;
const MAX_TREE_ENTRIES = 20000;
const MAX_TREE_DEPTH = 16;

const RAW_MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".avif": "image/avif", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};

export class SharedPathError extends Error {}

export function ensureRootDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

function resolveInside(root: string, rel: string, label = "目标目录"): string {
  if (typeof rel !== "string") throw new SharedPathError("路径不能为空");
  const norm = rel.trim().replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (path.isAbsolute(norm) || /^[a-zA-Z]:/.test(norm)) throw new SharedPathError("只收相对路径");
  if (norm.split("/").includes("..")) throw new SharedPathError("不许用 ..");
  const abs = path.resolve(root, norm);
  if (!isInside(root, abs)) throw new SharedPathError(`跑到${label}外面了`);
  if (fs.existsSync(abs)) {
    const real = fs.realpathSync(abs);
    if (!isInside(root, real)) throw new SharedPathError(`符号链接指向${label}外`);
    return real;
  }
  let q = path.dirname(abs);
  while (!fs.existsSync(q) && q !== path.dirname(q)) q = path.dirname(q);
  if (!isInside(root, fs.realpathSync(q))) throw new SharedPathError(`父目录指向${label}外`);
  return abs;
}

function sortEntries<T extends { kind: "file" | "dir"; name: string; mtime?: number }>(out: T[]): T[] {
  return out.sort((a, b) => {
    const at = a.mtime ?? 0;
    const bt = b.mtime ?? 0;
    if (at !== bt) return bt - at;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

function readHead(abs: string, limit: number): Buffer {
  const fd = fs.openSync(abs, "r");
  try {
    const buf = Buffer.alloc(limit);
    let offset = 0;
    while (offset < limit) {
      const n = fs.readSync(fd, buf, offset, limit - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/** 从 Markdown 文件前 4KB 提取首个一级标题（跳过 YAML frontmatter 与代码块）。 */
export function extractMdTitle(abs: string): string | undefined {
  const ext = path.extname(abs).toLowerCase();
  if (ext !== ".md" && ext !== ".markdown") return undefined;
  try {
    const buf = readHead(abs, MAX_TITLE_SCAN_BYTES);
    if (buf.includes(0)) return undefined;
    const lines = buf.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
    let i = 0;
    if (lines[0]?.trim() === "---") {
      i = 1;
      while (i < lines.length && lines[i].trim() !== "---" && lines[i].trim() !== "...") i += 1;
      i += 1;
    }
    let inFence = false;
    for (; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^(`{3,}|~{3,})/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const m = /^#\s+(.+)$/.exec(line);
      if (m) {
        const title = m[1].replace(/\s+#+\s*$/, "").trim();
        if (title) return title;
      }
    }
  } catch { /* 标题解析失败不影响文件展示 */ }
  return undefined;
}

export function listDirEntries(rootDir: string, subdir = "", opts: TreeOptions = {}): SharedFileEntry[] {
  const root = ensureRootDir(rootDir);
  const dir = subdir ? resolveInside(root, subdir, opts.label) : root;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new SharedPathError(`不是目录：${subdir}`);
  }
  const prefix = subdir.trim().replace(/^\/+|\/+$/g, "");
  const out: SharedFileEntry[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const abs = path.join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const stat = fs.statSync(abs);
    if (e.isDirectory()) {
      out.push({ path: rel, name: e.name, kind: "dir", mtime: stat.mtimeMs });
    } else if (e.isFile()) {
      const title = opts.extractMdTitle ? extractMdTitle(abs) : undefined;
      out.push({
        path: rel,
        name: e.name,
        kind: "file",
        bytes: stat.size,
        mtime: stat.mtimeMs,
        ...(title ? { title } : {}),
      });
    }
  }
  return sortEntries(out);
}

export function listDirTree(rootDir: string, opts: TreeOptions = {}): SharedFileNode[] {
  const root = ensureRootDir(rootDir);
  let count = 0;

  const walk = (dir: string, prefix: string, depth: number): SharedFileNode[] => {
    if (depth > MAX_TREE_DEPTH || count >= MAX_TREE_ENTRIES) return [];
    const out: SharedFileNode[] = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (count >= MAX_TREE_ENTRIES) break;
      if (e.name.startsWith(".")) continue;
      const abs = path.join(dir, e.name);
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const stat = fs.statSync(abs);
      if (e.isDirectory()) {
        count += 1;
        out.push({
          path: rel,
          name: e.name,
          kind: "dir",
          mtime: stat.mtimeMs,
          children: walk(abs, rel, depth + 1),
        });
      } else if (e.isFile()) {
        count += 1;
        const title = opts.extractMdTitle ? extractMdTitle(abs) : undefined;
        out.push({
          path: rel,
          name: e.name,
          kind: "file",
          bytes: stat.size,
          mtime: stat.mtimeMs,
          ...(title ? { title } : {}),
        });
      }
    }
    return sortEntries(out);
  };

  return walk(root, "", 0);
}

export function readSharedFile(rootDir: string, rel: string, label?: string): SharedFileContent {
  if (!rel || !rel.trim()) throw new SharedPathError("缺少路径");
  const root = ensureRootDir(rootDir);
  const abs = resolveInside(root, rel, label);
  if (!fs.existsSync(abs)) throw new SharedPathError(`没有这个文件：${rel}`);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new SharedPathError(`不是文件：${rel}`);
  const bytes = stat.size;
  const buf = readHead(abs, Math.min(bytes, MAX_PREVIEW_BYTES));
  const binary = buf.includes(0);
  return {
    path: rel.trim().replace(/\\/g, "/").replace(/^\.\/+/, ""),
    name: path.basename(abs),
    ext: path.extname(abs).slice(1).toLowerCase(),
    bytes,
    mtime: stat.mtimeMs,
    binary,
    truncated: bytes > MAX_PREVIEW_BYTES,
    content: binary ? "" : buf.toString("utf8"),
  };
}

export function readSharedRaw(rootDir: string, rel: string, label?: string): SharedFileRaw {
  if (!rel || !rel.trim()) throw new SharedPathError("缺少路径");
  const root = ensureRootDir(rootDir);
  const abs = resolveInside(root, rel, label);
  if (!fs.existsSync(abs)) throw new SharedPathError(`没有这个文件：${rel}`);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new SharedPathError(`不是文件：${rel}`);
  if (stat.size > MAX_RAW_BYTES) {
    throw new SharedPathError(`文件太大（${stat.size} 字节），原始预览上限 ${MAX_RAW_BYTES} 字节`);
  }
  const ext = path.extname(abs).toLowerCase();
  return {
    name: path.basename(abs),
    mime: RAW_MIME[ext] ?? "application/octet-stream",
    bytes: stat.size,
    buffer: fs.readFileSync(abs),
  };
}
