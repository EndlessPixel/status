#!/usr/bin/env node
/**
 * 服务可用性探测 —— GitHub Actions 每小时第 7 分钟运行一次，也支持手动补跑。
 *
 * 结果按 UTC 小时追加到 data/YYYY-MM.json，网站读取这些文件算出可用率与历史时间线。
 * 之所以不建数据库：一小时一条、一年不到九千条，JSON 足够，
 * 而且放公开仓库意味着数据本身也是可审计的。
 *
 * 数据格式（刻意做紧凑，月度文件里会有 700+ 条）：
 *   { "version": 1, "month": "2026-12", "checks": [ { "t": ISO时间, "r": { "web": [1, 230] } } ] }
 *   r 里每个服务是 [是否成功(0/1), 耗时毫秒]
 */

import fs from "node:fs/promises";
import path from "node:path";

/** 需要凭据的地址由 Actions secrets 注入；未配置的服务会被跳过，不记为故障 */
const SITE_URL = (process.env.STATUS_SITE_URL || "https://www.endlesspixel.cn").replace(/\/+$/, "");
const TARGET_API_URL = (process.env.STATUS_TARGET_API_URL || "").replace(/\/+$/, "");
const OPENROUTER_API_KEY = (process.env.OPENROUTER_API_KEY || "").trim();
const OPENROUTER_API_BASE_URL = (
  process.env.OPENROUTER_API_BASE_URL || "https://openrouter.ai/api/v1"
).replace(/\/+$/, "");
const PAID_API_BASE_URL = (process.env.PAID_API_BASE_URL || "").replace(/\/+$/, "");
const PAID_API_KEY = (process.env.PAID_API_KEY || "").trim();

const OUT_DIR = path.join(process.cwd(), "data");
/** 只保留最近 N 个月，避免仓库无限膨胀 */
const KEEP_MONTHS = 3;
/** 单次请求超时：整轮探测要在 Actions 的几分钟预算内跑完 */
const TIMEOUT_MS = 30000;
/** 手动补跑与定时任务可能挨得很近；50 分钟内不重复采样，避免统计窗口被同一小时刷屏 */
const MIN_INTERVAL_MS = 50 * 60 * 1000;
/** 手动排查时可设 FORCE_STATUS_CHECK=1 跳过去重 */
const FORCE = process.env.FORCE_STATUS_CHECK === "1";

function modelsUrl(baseUrl) {
  return baseUrl.endsWith("/v1") ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
}

function huanchengBaseUrl() {
  return PAID_API_BASE_URL.endsWith("/v1") ? PAID_API_BASE_URL.slice(0, -3) : PAID_API_BASE_URL;
}

/**
 * 探测目标。key 必须与网站侧 `lib/status-history.ts` 的映射一致。
 * `url()` 返回空字符串表示「没有配置地址」，此时跳过该服务。
 */
const SERVICES = [
  {
    key: "web",
    name: "网站",
    url: () => SITE_URL,
  },
  {
    key: "mc",
    name: "Minecraft 服务器",
    url: () => "https://api.mcsrvstat.us/3/epmc.qzz.io",
    // 接口本身 200 不代表服务器在线，要看 online 字段
    judge: (json) => json?.online === true,
  },
  {
    key: "openrouter",
    name: "AI 对话服务（OpenRouter）",
    url: () => (OPENROUTER_API_KEY ? modelsUrl(OPENROUTER_API_BASE_URL) : ""),
    headers: () => ({ Authorization: `Bearer ${OPENROUTER_API_KEY}` }),
  },
  {
    key: "huancheng",
    name: "AI 对话服务（新疆幻城）",
    // 地址和 key 缺一不可：都没配就跳过，不要记成故障
    url: () => (huanchengBaseUrl() && PAID_API_KEY ? `${huanchengBaseUrl()}/v1/models` : ""),
    headers: () => ({ Authorization: `Bearer ${PAID_API_KEY}` }),
  },
  {
    key: "monitor",
    name: "服务器性能监控",
    url: () => (TARGET_API_URL ? `${TARGET_API_URL}/api/data` : ""),
  },
];

/** 探测单个服务，返回 [ok, latencyMs]；跳过时返回 null */
async function probe(service) {
  const url = service.url();
  if (!url) return null;

  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "User-Agent": "EndlessPixel-StatusBot/1.0 (+https://www.endlesspixel.cn/status)",
        Accept: "application/json, text/html;q=0.9, */*;q=0.8",
        ...(service.headers?.() ?? {}),
      },
    });
    const latency = Date.now() - startedAt;

    if (!res.ok) {
      await res.body?.cancel();
      return [0, latency];
    }

    if (service.judge) {
      const json = await res.json().catch(() => null);
      return [service.judge(json) ? 1 : 0, latency];
    }

    // 正文用不上，拿到状态码就够了
    await res.body?.cancel();
    return [1, latency];
  } catch {
    return [0, Date.now() - startedAt];
  }
}

/** 本地时区无意义，统一用 UTC 月份分文件 */
function monthKey(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function main() {
  const now = new Date();
  const month = monthKey(now);
  await fs.mkdir(OUT_DIR, { recursive: true });

  const file = path.join(OUT_DIR, `${month}.json`);
  let data = { version: 1, month, checks: [] };
  try {
    data = JSON.parse(await fs.readFile(file, "utf8"));
    if (!Array.isArray(data.checks)) data.checks = [];
  } catch {
    // 文件不存在 = 本月第一条，用上面的空结构
  }

  const last = data.checks.at(-1);
  if (!FORCE && last && now.getTime() - Date.parse(last.t) < MIN_INTERVAL_MS) {
    console.log(`${now.toISOString()} 距离上次采样不足 50 分钟，跳过`);
    return;
  }

  const entries = await Promise.all(
    SERVICES.map(async (service) => {
      const result = await probe(service);
      return [service.key, result];
    }),
  );

  /** 只保留真的探测过的服务 */
  const results = {};
  for (const [key, value] of entries) {
    if (value) results[key] = value;
  }

  if (Object.keys(results).length === 0) {
    console.error("所有服务都没有可探测的地址，请检查 secrets 配置");
    process.exit(1);
  }

  data.checks.push({ t: now.toISOString(), r: results });
  // 按时间排序，避免手动补跑导致顺序错乱
  data.checks.sort((a, b) => a.t.localeCompare(b.t));

  await fs.writeFile(file, `${JSON.stringify(data)}\n`, "utf8");

  const summary = Object.entries(results)
    .map(([key, [ok, ms]]) => `${key}=${ok ? "up" : "DOWN"}(${ms}ms)`)
    .join(" ");
  console.log(`${now.toISOString()} ${summary} → ${file}`);

  // 清理过期月份
  const files = (await fs.readdir(OUT_DIR)).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort();
  const stale = files.slice(0, Math.max(0, files.length - KEEP_MONTHS));
  for (const name of stale) {
    await fs.unlink(path.join(OUT_DIR, name));
    console.log(`清理过期数据: ${name}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
