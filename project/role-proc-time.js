'use strict';

/**
 * R11-GF P1-3：进程启动时刻探针（发布锁回收用）。
 *
 * 为什么单独成模块：写入侧（role-integration.claimLock）与读取侧（role-run.defaultProbeLockOwner）
 * 必须用同一套「什么算可比的启动时刻」口径，否则两侧比的是两种语言环境下的不同文本。
 *
 * 关键约束（review-r11-g2 P1-3 根因二）：
 * `ps -o lstart=` 的输出随 LC_ALL / LC_TIME 与 procps / BusyBox 变体漂移，旧实现直接拿 trim()
 * 的任意字符串逐字节比较，于是「格式不认识的垃圾输出」恒不等于记录值 → 被判定 pid 复用 → 活锁被删。
 * 现在：
 * 1. 强制 LC_ALL=C 跑 ps（不受用户系统语言影响）；
 * 2. 解析成**数值**（epoch 毫秒）再落盘与比较，锁里不存原始文本；
 * 3. 解析不出来（空输出、垃圾、中文/en_GB 等格式漂移、ps 不可用）一律返回 null，
 *    调用方据此走 uncertain，绝不判死。
 */

const { execFileSync } = require('node:child_process');

// C 语言环境下的 lstart 形状："Sun Nov 29 17:51:01 2026"（个位日期 ps 会补空格）。
const PS_LSTART_RE = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const MONTH_INDEX = Object.freeze({
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
});

/** ps 调用环境在调用时构造，PATH 等运行时变量才生效（测试要能塞入假 ps）。 */
function psExecEnv(baseEnv = process.env) {
  return { ...baseEnv, LC_ALL: 'C', LC_TIME: 'C', LANG: 'C' };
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
  return Date.UTC(year, month, day, hour, minute, second);
}

/**
 * 读取 pid 的启动时刻（epoch 毫秒）。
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
  return parseProcStartTime(out);
}

/** 归一化「锁里记录的启动时刻」：数值直接用；旧文本尽量解析成数值；都认不出 → null。 */
function normalizeRecordedStartTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string') return parseProcStartTime(value);
  return null;
}

module.exports = {
  PS_LSTART_RE,
  psExecEnv,
  parseProcStartTime,
  readProcessStartTime,
  normalizeRecordedStartTime,
};
