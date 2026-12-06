'use strict';

/**
 * C6 打包：Mac App 的补签钩子（未签名期 ad-hoc，正式签名期自动让路）。
 *
 * 起因：arm64 的 .app 若完全不带签名，双击会被 Gatekeeper 判「已损坏」；
 * 但正式签名/公证要 Apple Developer Program（$99/年），老板还没点头。
 * 折中做法：electron-builder 配置里 identity: null 跳过正式签名，
 * 在这里用 `codesign --sign -`（ad-hoc）给整个 .app 补一个本地临时签名，
 * 保证在本机与「右键→打开」场景能启动。之后的正式签名/公证见 docs/handoff-c6.md。
 *
 * 一旦拿到 Developer ID 证书（mac.identity 设为证书名，或给 CSC_LINK/CSC_NAME），
 * 本钩子自动跳过，避免把 electron-builder 刚签好的 Developer ID 签名覆盖成 ad-hoc。
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');

function shouldSkipAdHoc(context) {
  const macOptions = context.packager.platformSpecificBuildOptions || {};
  const identity = macOptions.identity;
  if (identity === null) return false; // 显式要求跳过正式签名 → 走 ad-hoc
  if (typeof identity === 'string' && identity.trim()) return true; // 指定了证书 → 让官方签名生效
  if (process.env.CSC_LINK || process.env.CSC_NAME) return true; // 走证书环境变量 → 同上
  return false;
}

exports.default = async function afterPack(context) {
  if (process.platform !== 'darwin') return;
  if (shouldSkipAdHoc(context)) {
    console.log('[c6] 检测到正式签名配置，跳过 ad-hoc 补签（交由 electron-builder 签名/公证）');
    return;
  }

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = path.join(context.appOutDir, appName);

  // 先清掉 electron 预编译包自带的 Electron Framework 签名残留，再整体 ad-hoc 重签。
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], {
    stdio: 'inherit',
  });

  // 校验签名确实落在产物上，失败就让整次打包失败（不静默产出坏包）。
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
    stdio: 'inherit',
  });
  console.log(`[c6] ad-hoc signed: ${appPath}`);
};
