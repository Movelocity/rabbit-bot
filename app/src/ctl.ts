/** 运维命令：pause / resume / fresh / status / usage / wakes / plans / handoffs / identities / link / models */
import "./env-defaults.ts";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.ts";
import { Store } from "./core/db.ts";
import { dayKey, fmtLocal } from "./core/time.ts";
import { listBoards } from "./core/board.ts";
import { boardDir } from "./core/runtime.ts";

async function main() {
  const [cmd = "status", ...args] = process.argv.slice(2);
  const cfg = loadConfig();
  if (cmd === "models") {
    const { listAgyModels, probeAgy } = await import("./ops/agy.ts");
    const { listCodexModels, probeCodex } = await import("./ops/codex.ts");
    const [agy, codex] = await Promise.all([probeAgy(), probeCodex()]);
    if (agy.available && (!args[0] || args[0] === "antigravity")) {
      const agyList = await listAgyModels();
      const ids = agyList.map((m) => m.model);
      console.log(`antigravity [agy ${agy.version}] (${ids.length}): ${args[0] ? ids.join(", ") : ids.slice(0, 6).join(", ") + (ids.length > 6 ? " …" : "")}`);
    }
    if (codex.available && (!args[0] || args[0] === "codex")) {
      const codexList = listCodexModels();
      const ids = codexList.map((m) => m.model);
      console.log(`codex [${codex.version}] (${ids.length}): ${args[0] ? ids.join(", ") : ids.slice(0, 6).join(", ") + (ids.length > 6 ? " …" : "")}`);
    }
    const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
    const rt = await ModelRuntime.create({ authPath: path.join(cfg.dataDir, "pi-agent/auth.json"), modelsPath: path.join(cfg.dataDir, "pi-agent/models.json") });
    const by = new Map<string, string[]>();
    const filterArg = args[0] === "antigravity" || args[0] === "codex" ? "__none__" : args[0];
    for (const m of rt.getModels(filterArg)) {
      (by.get(m.provider) ?? by.set(m.provider, []).get(m.provider)!).push(m.id);
    }
    for (const [p, ids] of by) console.log(`${p} (${ids.length}): ${args[0] ? ids.join(", ") : ids.slice(0, 6).join(", ") + (ids.length > 6 ? " …" : "")}`);
    const avail = await rt.getAvailable();
    const providers = [
      ...(agy.available ? ["antigravity"] : []),
      ...(codex.available ? ["codex"] : []),
      ...new Set(avail.map((m) => m.provider)),
    ];
    console.log(`\n当前有凭据可用的 provider：${providers.join(", ") || "（无）"}`);
    return;
  }
  const store = new Store(path.join(cfg.dataDir, "rabbit-bot.db"));
  const out = (x: unknown) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
  switch (cmd) {
    case "pause": store.setPaused(true); out("已暂停（消息仍会入池，但不会唤醒 Agent）"); break;
    case "resume": store.setPaused(false); out("已恢复"); break;
    case "fresh": {
      // 下次唤醒换新会话：改完 prompt / 换了人设 / 工具大改之后，让她别带着旧上下文继续
      const flag = path.join(cfg.dataDir, "run", "fresh-session");
      fs.mkdirSync(path.dirname(flag), { recursive: true });
      fs.writeFileSync(flag, new Date().toISOString());
      out("已标记：下一次唤醒会开新会话（不用重启）");
      break;
    }
    case "status": {
      const day = dayKey(Date.now());
      out({ paused: store.isPaused(), today: day, usage: store.getUsage(day), limits: cfg.limits, pools: store.listPools().length, unreadPools: store.poolsWithUnread(), activePlans: listBoards(boardDir(cfg), "active").length, handoffs: store.listHandoffs().length });
      break;
    }
    case "usage": {
      // 除了原始表，多给两行人看的：今天花了多少钱、缓存命中率多少（2026-11-07）
      const rows = store.db.prepare("SELECT * FROM usage_daily ORDER BY day DESC LIMIT 14").all() as any[];
      out(rows);
      const fx = Number(cfg.limits.usdCny ?? 7.1) || 7.1;
      const lines = rows.map((r) => {
        const inTok = (r.cache_hit ?? 0) + (r.cache_miss ?? 0);
        const hit = inTok > 0 ? ((r.cache_hit ?? 0) / inTok) * 100 : 0;
        return `${r.day}  ¥${(((r.cost_usd ?? 0) * fx)).toFixed(3)}  hit ${hit.toFixed(1)}%  in ${inTok} out ${r.out_tokens ?? 0} calls ${r.llm_calls}`;
      });
      out(lines.join("\n"));
      break;
    }
    case "wakes": out(store.recentWakeLogs(Number(args[0] ?? 10))); break;
    case "pools": {
      const all = args[0] === "all" || args[0] === "archived";
      out(store.listPools({ includeArchived: all }).map((p) => ({ alias: store.poolAlias(p.pool_id), ...p, last: p.last_msg_at ? fmtLocal(p.last_msg_at) : null })));
      break;
    }
    case "archive":
    case "unarchive": {
      const ref = args[0];
      if (!ref) { out(`用法：ctl ${cmd} <pool_id|p别>  （pools 先看别名）`); process.exit(1); }
      if (!store.archivePool(ref, cmd === "archive")) { out(`没有这个池：${ref}`); process.exit(1); }
      out(`已${cmd === "archive" ? "归档" : "解档"} ${ref}${cmd === "archive" ? "（历史仍可用 pools archived 查看）" : ""}`);
      break;
    }
    case "plans": out(listBoards(boardDir(cfg), args[0] === "all" ? "all" : "active").map((b) => ({ id: b.slug, title: b.title, status: b.status, goals: `${b.goals.filter((g) => g.done).length}/${b.goals.length}`, progress: b.progress.length }))); break;
    case "handoffs": out(store.listHandoffs()); break;
    case "identities": out(store.listIdentities()); break;
    case "link": {
      const [platform, pid, uid] = args;
      if (!platform || !pid || !uid) { out("用法：ctl link <platform> <platform_user_id> <user_id>"); process.exit(1); }
      store.linkIdentity(platform, pid, uid); out(`已把 ${platform}:${pid} 映射到 ${uid}`); break;
    }
    default: out(`未知命令 ${cmd}`); process.exit(1);
  }
  store.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
