// pm2 托管（macOS / Linux / WSL2；launchctl bootstrap 在 Hermes 网关内被拦，用 pm2 做持久化）
//   pm2 start ecosystem.config.cjs && pm2 save
// 环境变量由 scripts/run.sh 在 preflight 里按 RABBIT_BOT_PROFILE 读取 ~/.rabbit-bot/<profile>/credentials/env，本文件不写密钥。
// 如需同时跑第二个 profile，复制下面对象并修改 name / env.RABBIT_BOT_PROFILE / out_file / error_file 即可。
const os = require("node:os");
const path = require("node:path");

const profile = process.env.RABBIT_BOT_PROFILE || "profile-A";
const profileDir = path.join(os.homedir(), ".rabbit-bot", profile);

module.exports = {
  apps: [{
    name: `rabbit-bot-${profile}`,
    cwd: __dirname,
    script: "scripts/run.sh",
    args: "fg",
    interpreter: "/bin/bash",
    env: {
      RABBIT_BOT_PROFILE: profile,
    },
    autorestart: true,
    stop_exit_codes: [2, 3],
    kill_timeout: 30000,
    max_restarts: 50,
    exp_backoff_restart_delay: 5000,
    merge_logs: true,
    time: true,
    out_file: path.join(profileDir, "logs", "pm2.out.log"),
    error_file: path.join(profileDir, "logs", "pm2.err.log"),
  }],
};
