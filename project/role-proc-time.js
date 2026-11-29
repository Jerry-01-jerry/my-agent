'use strict';

/**
 * R11-GF P1-3 / R11-GF2 P2-1：进程启动时刻探针（发布锁回收用）。
 *
 * 为什么单独成模块：写入侧（role-integration.claimLock）与读取侧（role-run.defaultProbeLockOwner）
 * 必须用同一套「什么算可比的启动时刻」口径，否则两侧比的是两种语言环境 / 两种时区下的不同文本。
 *
 * 关键约束（review-r11-g2 P1-3 根因二 + review-r11-gf P2-1）：
 * 1. `ps -o lstart=` 的输出既随 LC_ALL / LC_TIME 漂移，也随 **进程环境里的 TZ** 漂移：
 *    同一个进程在 TZ=UTC 下是 10:15:42，在老板本机时区下是 02:15:42。旧实现解析时按 UTC 归一、
 *    却让 ps 用调用方时区输出，于是「换个 TZ 再探活」就会被判成 pid 复用、把活锁删掉。
 *    现在 ps 一律以 `TZ=UTC LC_ALL=C` 调用，**写入与探活同一时区**。
 * 2. 锁里存的不是裸数字，而是带时区标记的记录 `{ zone: 'UTC', epochMs }`：
 *    没有时区标记的旧锁（裸数字 / 旧文本）一律视为不可比 → 调用方走 uncertain 保留锁，
 *    绝不因为「猜它是本地时间还是 UTC」把活锁判死。
 * 3. 解析不出来（空输出、垃圾、中文/en_GB 等格式漂移、ps 不可用）一律返回 null，
 *    调用方据此走 uncertain，绝不判死。
 */

const { execFileSync } = require('node:child_process');

// ps 固定在此环境里跑：LC 系列定格式，TZ 定时刻口径（写入与探活必须同一时区）。
const PROC_START_TIME_ZONE = 'UTC';

// C 语言环境下的 lstart 形状："Sun Nov 29 17:51:01 2026"（个位日期 ps 会补空格）。
const PS_LSTART_RE = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const MONTH_INDEX = Object.freeze({
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
});

/** ps 调用环境在调用时构造，PATH 等运行时变量才生效（测试要能塞入假 ps），时区固定 UTC。 */
function psExecEnv(baseEnv = process.env) {
  return { ...baseEnv, TZ: PROC_START_TIME_ZONE, LC_ALL: 'C', LC_TIME: 'C', LANG: 'C' };
}

/**
 * 把 ps 的 lstart 文本解析成 epoch 毫秒（按 UTC 口径归一，只用于同机同口径比较）。
 * 形状不认识 / 字段越界 → null。
 */
function parseProcStartTime(raw) {
  if (typeof raw !== 'string') return null;
  const compact = raw.trim().replace(/\s+/g, ' ');
  if (!compact) return null;
  const m = PS_LSTART_RE.exec(compact);
  if (!m) return null;
  const month = MONTH_INDEX[m[1]];
  if (month === undefined) return null;
  const day = Number(m[2]);
  const hour = Number(m[3]);
  const minute = Number(m[4]);
  const second = Number(m[5]);
  const year = Number(m[6]);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  if (!Number.isInteger(hour) || hour > 23) return null;
  if (!Number.isInteger(minute) || minute > 59) return null;
  if (!Number.isInteger(second) || second > 60) return null;
  if (!Number.isInteger(year) || year < 1970 || year > 2200) return null;
  const epochMs = Date.UTC(year, month, day, hour, minute, second);
  // R11-GF3 ②：字段范围合法不等于日期存在。Feb 31 / Apr 31 / 2 月 30 日这类「不存在的日期」
  // 会被 Date.UTC 静默进位（Feb 31 → Mar 3），一旦拿它去比对 pid 启动时刻就会把活锁判死。
  // 这里用回验：把 epoch 再读回年月日时分秒，逐项与原文相等才算真日期；不等即 null → uncertain。
  const back = new Date(epochMs);
  if (
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month ||
    back.getUTCDate() !== day ||
    back.getUTCHours() !== hour ||
    back.getUTCMinutes() !== minute ||
    back.getUTCSeconds() !== second
  ) {
    return null;
  }
  return epochMs;
}

/**
 * 读取 pid 的启动时刻记录 `{ zone: 'UTC', epochMs }`。
 * 进程不存在、ps 报错、空输出、输出形状不认识 → null。
 */
function readProcessStartTime(pid, { env = process.env, exec = execFileSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let out = null;
  try {
    out = exec('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
      env: psExecEnv(env),
    });
  } catch (_) {
    return null;
  }
  const epochMs = parseProcStartTime(out);
  if (epochMs === null) return null;
  return { zone: PROC_START_TIME_ZONE, epochMs };
}

/**
 * 归一化「锁里记录的启动时刻」：只认带 UTC 时区标记的记录。
 * 裸数字 / 旧文本 / 其它形状（未标时区）→ null，调用方必须走 uncertain。
 */
function normalizeRecordedStartTime(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.zone !== PROC_START_TIME_ZONE) return null;
  if (!Number.isSafeInteger(value.epochMs)) return null;
  return value.epochMs;
}

module.exports = {
  PROC_START_TIME_ZONE,
  PS_LSTART_RE,
  psExecEnv,
  parseProcStartTime,
  readProcessStartTime,
  normalizeRecordedStartTime,
};
