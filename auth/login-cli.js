#!/usr/bin/env node
'use strict';
// D1 真机登录与最小请求自检脚本：
// 用法：cd ~/Desktop/my-agent && node auth/login-cli.js
// 可选参数：
//   --reauth       强制重新发起浏览器登录
//   --logout       退出登录并吊销远端 refresh_token
//   --status       仅查看当前登录状态（不打印任何令牌明文）
//   --model <slug> 指定最小探测请求使用的模型（默认自动从 /v1/models 取第一个可用模型或 gpt-5-mini）

const { createChatGptAuthManager, CHATGPT_AUTH_UI_COPY } = require('./index');

function parseArgs(argv) {
  const opts = { reauth: false, logout: false, status: false, model: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--reauth') opts.reauth = true;
    else if (a === '--logout') opts.logout = true;
    else if (a === '--status') opts.status = true;
    else if (a === '--model' && argv[i + 1]) {
      opts.model = String(argv[i + 1]).trim();
      i += 1;
    }
  }
  return opts;
}

async function runCli(argv = process.argv.slice(2), manager = createChatGptAuthManager()) {
  const opts = parseArgs(argv);

  if (opts.status) {
    const st = manager.getStatus();
    console.log(JSON.stringify({
      signedIn: st.signedIn,
      planUsageEnabled: st.planUsageEnabled,
      extAgentHostId: st.extAgentHostId,
      storage: st.storage.backend,
      activeAccount: st.activeAccount,
      notice: CHATGPT_AUTH_UI_COPY.eligibilityNotice,
    }, null, 2));
    return { ok: true, status: st };
  }

  if (opts.logout) {
    const out = await manager.signOut();
    console.log(out.detail || '已退出登录。');
    return out;
  }

  console.log(`=== ${CHATGPT_AUTH_UI_COPY.buttonLabel} (${CHATGPT_AUTH_UI_COPY.buttonLabelEn}) ===`);
  console.log(`提示：${CHATGPT_AUTH_UI_COPY.eligibilityNotice}`);

  let tok = opts.reauth ? { ok: false, error: 'REAUTH_REQUESTED' } : await manager.getChatGptPlanToken();
  if (!tok.ok) {
    const st = manager.getStatus();
    const reauthId = opts.reauth && st.activeAccount ? st.activeAccount.accountId : null;
    console.log('\n正在启动本地 127.0.0.1 回调服务并打开浏览器登录 ChatGPT…');
    const signRes = await manager.signIn({
      accountId: reauthId,
      onAuthorizationUrl: async (url) => {
        console.log('\n如果浏览器没有自动弹出，请手动复制以下链接到浏览器完成登录：\n');
        console.log(url);
        console.log('');
        const { execFile } = require('node:child_process');
        const bin = process.platform === 'darwin' ? 'open' : (process.platform === 'win32' ? 'cmd' : 'xdg-open');
        const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
        execFile(bin, args, () => {});
      },
    });
    if (!signRes.ok) {
      console.error(`登录失败 [${signRes.error}]：${signRes.detail}`);
      return signRes;
    }
    console.log(`登录成功：账号 ${signRes.account.label}，已签发 client_id=${signRes.account.issuedClientId}`);
    if (!signRes.planUsageEnabled) {
      console.error(CHATGPT_AUTH_UI_COPY.planDisabledNotice);
      return { ok: false, error: 'PLAN_USAGE_DISABLED', detail: CHATGPT_AUTH_UI_COPY.planDisabledNotice };
    }
    tok = await manager.getChatGptPlanToken();
    if (!tok.ok) {
      console.error(`获取套餐令牌失败 [${tok.error}]：${tok.detail}`);
      return tok;
    }
  } else {
    console.log(`已复用本机登录：${tok.account.label}（client_id=${tok.issuedClientId}${tok.refreshed ? '，已自动续期' : ''}）`);
  }

  // 拉取账号可用模型并执行一次最小 Responses API 请求（store: false, stream: true）
  let selectedModel = opts.model;
  if (!selectedModel) {
    const listRes = await manager.fetchModels();
    if (listRes.ok && Array.isArray(listRes.models) && listRes.models.length > 0) {
      selectedModel = listRes.models[0].slug;
      console.log(`可用模型数：${listRes.models.length}，选用首个模型：${selectedModel}`);
    } else {
      selectedModel = 'gpt-5-mini';
      console.log(`模型目录拉取未返回列表，使用默认探测模型：${selectedModel}`);
    }
  }

  console.log(`\n正在通过 ChatGPT 套餐调用 Responses API（model=${selectedModel}, store=false, stream=true）…`);
  const probe = await manager.probeResponses({
    model: selectedModel,
    prompt: 'Reply with OK in one word.',
  });
  if (!probe.ok) {
    console.error(`最小请求失败 [${probe.error}]：${probe.detail}`);
    return probe;
  }

  console.log('\n=== 最小请求成功 ===');
  console.log(`真实模型回显 (observedModel): ${probe.observedModel || '(未回显)'}`);
  console.log(`模型回复: ${probe.text || '(空)'}`);
  return { ok: true, observedModel: probe.observedModel, text: probe.text };
}

if (require.main === module) {
  runCli().then((res) => {
    process.exitCode = res && res.ok ? 0 : 1;
  }).catch((err) => {
    console.error(err && err.message ? err.message : String(err));
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, runCli };
