'use strict';
// 智谱图片生成工具（B3 工具箱）：
// - 默认草稿：智谱免费模型 cogview-3-flash（tier: 'free'）
// - 付费精修：cogview-4 / cogview-4-250304（0.06 元/次）、glm-image（0.1 元/次）（tier: 'paid'）
// - 红线硬约束：
//   1) 付费档必须弹红线确认卡（PAID_APPROVAL_REQUIRED / confirmPaidImage），未批准绝不发请求；
//   2) 免费档失败/限流/出错时，永不自动切换到付费模型（autoFallbackToPaid: false）；
//   3) 绝不自行读取 .env；key 仅取宿主 hostConfig.apiKey 或 process.env.ZHIPU_API_KEY；
//   4) 仅允许官方主机 https://open.bigmodel.cn/api/paas/v4/images/generations，redirect: 'error' 拒收 3xx；
//   5) 两段式密钥全量脱敏；图片落盘受沙盒路径守卫约束。

const path = require('node:path');
const { isAllowedZhipuUrl, redactZhipuSecret, classifyZhipuError } = require('../providers/zhipu');
const { resolveToolboxPath, isWithinAllowedScope, writeBinarySafely } = require('./path-guard');

const DEFAULT_IMAGE_ENDPOINT = 'https://open.bigmodel.cn/api/paas/v4/images/generations';
const FREE_DRAFT_MODEL = 'cogview-3-flash';
const DEFAULT_PAID_MODEL = 'cogview-4';
const DEFAULT_SIZE = '1024x1024';
const DEFAULT_TIMEOUT_MS = 60 * 1000;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

// 智谱官方图像生成模型清单（核实自 docs.bigmodel.cn/cn/guide/start/pricing 与 api-reference）
const ZHIPU_IMAGE_MODELS = Object.freeze([
  Object.freeze({
    id: 'cogview-3-flash',
    tier: 'free',
    free: true,
    priceLabel: '免费（草稿默认）',
    priceFenPerImage: 0,
    vendor: 'zhipu',
  }),
  Object.freeze({
    id: 'cogview-4',
    tier: 'paid',
    free: false,
    priceLabel: '付费 0.06 元/张',
    priceFenPerImage: 6,
    vendor: 'zhipu',
  }),
  Object.freeze({
    id: 'cogview-4-250304',
    tier: 'paid',
    free: false,
    priceLabel: '付费 0.06 元/张',
    priceFenPerImage: 6,
    vendor: 'zhipu',
  }),
  Object.freeze({
    id: 'glm-image',
    tier: 'paid',
    free: false,
    priceLabel: '付费 0.10 元/张',
    priceFenPerImage: 10,
    vendor: 'zhipu',
  }),
]);

const IMAGE_MODEL_MAP = new Map(ZHIPU_IMAGE_MODELS.map((m) => [m.id, m]));

const ALLOWED_SIZES = new Set([
  '1024x1024',
  '768x1344',
  '864x1152',
  '1344x768',
  '1152x864',
  '1440x720',
  '720x1440',
  '1280x1280',
]);

function getImageModelMeta(modelId) {
  if (typeof modelId !== 'string') return null;
  const hit = IMAGE_MODEL_MAP.get(modelId.trim());
  return hit ? { ...hit } : null;
}

/**
 * 解析本次生图请求的档位与模型。
 * 未指定时默认免费草稿 cogview-3-flash；永不静默升级为付费档。
 */
function resolveImageModelSelection({ tier = 'free', model = null } = {}) {
  const reqTier = typeof tier === 'string' ? tier.trim().toLowerCase() : 'free';
  if (model && typeof model === 'string' && model.trim()) {
    const meta = getImageModelMeta(model.trim());
    if (!meta) {
      return {
        ok: false,
        error: 'INVALID_IMAGE_MODEL',
        detail: `不支持的智谱生图模型：${model}。可选：${ZHIPU_IMAGE_MODELS.map((m) => m.id).join('、')}`,
      };
    }
    if (reqTier === 'free' && !meta.free) {
      return {
        ok: false,
        error: 'PAID_MODEL_IN_FREE_TIER',
        detail: `模型 ${meta.id} 为付费档（${meta.priceLabel}），不可在 free 档位下静默调用，请显式申请付费确认。`,
        modelMeta: meta,
      };
    }
    return { ok: true, modelMeta: meta };
  }
  if (reqTier === 'paid') {
    return { ok: true, modelMeta: getImageModelMeta(DEFAULT_PAID_MODEL) };
  }
  return { ok: true, modelMeta: getImageModelMeta(FREE_DRAFT_MODEL) };
}

function buildPaidApprovalCard({ modelMeta, prompt, size, outputPath, reason }) {
  return {
    kind: 'paid_image_generation',
    riskLevel: 'red',
    title: '付费图片生成确认（红线）',
    vendor: '智谱（BigModel）',
    model: modelMeta.id,
    tier: 'paid',
    priceLabel: modelMeta.priceLabel,
    estimatedFen: modelMeta.priceFenPerImage,
    size,
    outputPath: outputPath || null,
    promptSummary: String(prompt || '').slice(0, 120),
    reason: typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : '使用智谱付费高清生图模型，将产生按次费用。',
    note: '确认后仅放行本次单次生成，不会自动切换到付费档。',
  };
}

function getZhipuImageApiKey(hostConfig = null) {
  if (hostConfig && typeof hostConfig.apiKey === 'string' && hostConfig.apiKey.trim()) {
    return hostConfig.apiKey.trim();
  }
  if (typeof process.env.ZHIPU_API_KEY === 'string' && process.env.ZHIPU_API_KEY.trim()) {
    return process.env.ZHIPU_API_KEY.trim();
  }
  return '';
}

function isAllowedImageDownloadUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    return { ok: false, detail: '图片下载地址非法。' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, detail: '仅允许通过 HTTPS 下载生成的图片。' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, detail: '图片下载地址不得包含认证信息。' };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * 调用智谱官方图片生成接口并落盘。
 * 强制红线：
 * - 免费草稿默认 cogview-3-flash；失败绝不自动切付费（autoFallbackToPaid: false）
 * - 付费模型必须经过付费确认卡批准（confirmPaidImage 或 paidApproved === true），否则零请求返回 needsApproval: true
 */
async function generateImage(spec = {}, options = {}) {
  const {
    sandboxDir = null,
    allowedPaths = [],
    readOnly = false,
    hostConfig = null,
    fetchFn = fetch,
    confirmPaidImage = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
  } = options;

  if (readOnly) {
    return { ok: false, error: 'READ_ONLY_MODE', detail: '当前为只读模式，禁止生成图片。', autoFallbackToPaid: false };
  }

  const prompt = typeof spec.prompt === 'string' ? spec.prompt.trim() : '';
  if (!prompt) {
    return { ok: false, error: 'INVALID_PROMPT', detail: '图片描述 prompt 不能为空。', autoFallbackToPaid: false };
  }

  const size = typeof spec.size === 'string' && spec.size.trim() ? spec.size.trim() : DEFAULT_SIZE;
  if (!ALLOWED_SIZES.has(size)) {
    return {
      ok: false,
      error: 'INVALID_SIZE',
      detail: `不支持的图片尺寸：${size}。可选：${[...ALLOWED_SIZES].join('、')}`,
      autoFallbackToPaid: false,
    };
  }

  const selection = resolveImageModelSelection({ tier: spec.tier, model: spec.model });
  if (!selection.ok) {
    // 若在 free 档指定了付费模型，也按需弹卡返回，绝不静默放行
    if (selection.error === 'PAID_MODEL_IN_FREE_TIER' && selection.modelMeta) {
      const card = buildPaidApprovalCard({
        modelMeta: selection.modelMeta,
        prompt,
        size,
        outputPath: spec.path,
        reason: spec.reason,
      });
      return {
        ok: false,
        needsApproval: true,
        error: 'PAID_APPROVAL_REQUIRED',
        detail: selection.detail,
        approvalCard: card,
        autoFallbackToPaid: false,
      };
    }
    return { ok: false, error: selection.error, detail: selection.detail, autoFallbackToPaid: false };
  }

  const modelMeta = selection.modelMeta;

  // 校验输出路径（如果指定了 path，必须在沙盒允许范围内）
  let targetAbs = null;
  let targetRel = null;
  if (typeof spec.path === 'string' && spec.path.trim()) {
    const rawPath = spec.path.trim();
    const normalizedPath = /\.(png|jpe?g|webp)$/i.test(rawPath) ? rawPath : `${rawPath}.png`;
    if (sandboxDir) {
      const resolved = resolveToolboxPath(sandboxDir, normalizedPath, {
        allowMissingLeaf: true,
        allowedExtensions: ['.png', '.jpg', '.jpeg', '.webp'],
      });
      if (!resolved.ok) {
        return { ok: false, error: resolved.code, detail: resolved.detail, autoFallbackToPaid: false };
      }
      if (!isWithinAllowedScope(resolved.relPath, allowedPaths)) {
        return {
          ok: false,
          error: 'WRITE_NOT_APPROVED',
          detail: `路径 ${resolved.relPath} 超出批准写集范围。`,
          autoFallbackToPaid: false,
        };
      }
      targetAbs = resolved.absPath;
      targetRel = resolved.relPath;
    } else {
      targetAbs = path.resolve(normalizedPath);
      targetRel = normalizedPath;
    }
  }

  // ── 付费档红线卡门控：未批准前零网络请求 ─────────────────────────────────
  if (!modelMeta.free) {
    const approvalCard = buildPaidApprovalCard({
      modelMeta,
      prompt,
      size,
      outputPath: targetRel,
      reason: spec.reason,
    });
    const preApproved = spec.paidApproved === true;
    if (!preApproved) {
      if (typeof confirmPaidImage !== 'function') {
        return {
          ok: false,
          needsApproval: true,
          error: 'PAID_APPROVAL_REQUIRED',
          detail: `模型 ${modelMeta.id} 属于付费档（${modelMeta.priceLabel}），需弹出红线确认卡经用户批准后才能调用；不会自动切付费。`,
          approvalCard,
          autoFallbackToPaid: false,
        };
      }
      let decision = null;
      try {
        decision = await confirmPaidImage(approvalCard);
      } catch (err) {
        return {
          ok: false,
          error: 'PAID_APPROVAL_ERROR',
          detail: `付费确认卡执行异常：${(err && err.message) || String(err)}`,
          approvalCard,
          autoFallbackToPaid: false,
        };
      }
      const approved = decision === true || Boolean(decision && decision.approved === true);
      if (!approved) {
        return {
          ok: false,
          error: 'PAID_APPROVAL_DENIED',
          detail: '用户拒绝了付费图片生成确认卡，已中止（未发起付费请求）。',
          approvalCard,
          autoFallbackToPaid: false,
        };
      }
    }
  }

  // 校验 API Key 与官方主机白名单
  const apiKey = getZhipuImageApiKey(hostConfig);
  if (!apiKey) {
    return {
      ok: false,
      error: 'NO_KEY',
      detail: '未配置 ZHIPU_API_KEY，无法调用智谱生图接口。',
      model: modelMeta.id,
      tier: modelMeta.tier,
      autoFallbackToPaid: false,
    };
  }

  const endpoint = (hostConfig && typeof hostConfig.imageEndpoint === 'string' && hostConfig.imageEndpoint.trim())
    ? hostConfig.imageEndpoint.trim()
    : DEFAULT_IMAGE_ENDPOINT;
  const urlCheck = isAllowedZhipuUrl(endpoint);
  if (!urlCheck.ok) {
    return {
      ok: false,
      error: urlCheck.error,
      detail: urlCheck.detail,
      model: modelMeta.id,
      tier: modelMeta.tier,
      autoFallbackToPaid: false,
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1000, timeoutMs));

  try {
    const payload = {
      model: modelMeta.id,
      prompt,
      size,
    };
    if (typeof spec.quality === 'string' && (spec.quality === 'hd' || spec.quality === 'standard')) {
      payload.quality = spec.quality;
    }

    const res = await fetchFn(urlCheck.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: controller.signal,
    });

    if (!res) {
      return { ok: false, error: 'NETWORK', detail: '智谱生图接口无响应。', model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
    }
    if (res.redirected === true || res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      return { ok: false, error: 'REDIRECT_BLOCKED', detail: '智谱生图接口拒绝重定向。', model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
    }

    const rawText = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
    let json = null;
    try { json = rawText ? JSON.parse(rawText) : null; } catch (_) { json = null; }

    if (!res.ok) {
      const cls = classifyZhipuError(res.status, json, rawText, apiKey);
      return {
        ok: false,
        error: cls.error,
        status: res.status,
        ...(cls.bizCode ? { bizCode: cls.bizCode } : {}),
        detail: cls.detail,
        model: modelMeta.id,
        tier: modelMeta.tier,
        // 硬保证：免费档报错绝不自动切付费
        autoFallbackToPaid: false,
      };
    }

    const first = json && Array.isArray(json.data) && json.data[0] ? json.data[0] : null;
    if (!first || (!first.url && !first.b64_json)) {
      return {
        ok: false,
        error: 'BAD_RESPONSE',
        detail: '智谱生图返回缺少图片地址或数据。',
        model: modelMeta.id,
        tier: modelMeta.tier,
        autoFallbackToPaid: false,
      };
    }

    let imgBuf = null;
    if (typeof first.b64_json === 'string' && first.b64_json.trim()) {
      imgBuf = Buffer.from(first.b64_json.trim(), 'base64');
    } else if (typeof first.url === 'string' && first.url.trim() && targetAbs) {
      const dlCheck = isAllowedImageDownloadUrl(first.url);
      if (!dlCheck.ok) {
        return { ok: false, error: 'DISALLOWED_IMAGE_URL', detail: dlCheck.detail, model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
      }
      const dlRes = await fetchFn(dlCheck.url, { method: 'GET', redirect: 'error', signal: controller.signal });
      if (!dlRes || !dlRes.ok) {
        return {
          ok: false,
          error: 'IMAGE_DOWNLOAD_FAILED',
          detail: `下载生成图片失败（HTTP ${(dlRes && dlRes.status) || 0}）。`,
          model: modelMeta.id,
          tier: modelMeta.tier,
          autoFallbackToPaid: false,
        };
      }
      const ab = await dlRes.arrayBuffer();
      imgBuf = Buffer.from(ab);
    }

    let writeRes = null;
    if (targetAbs && imgBuf) {
      if (imgBuf.length > MAX_IMAGE_BYTES) {
        return { ok: false, error: 'IMAGE_TOO_LARGE', detail: '生成图片超过大小上限（15MB）。', model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
      }
      writeRes = writeBinarySafely(targetAbs, imgBuf);
      if (!writeRes.ok) {
        return { ok: false, error: writeRes.code, detail: writeRes.detail, model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
      }
    }

    return {
      ok: true,
      model: modelMeta.id,
      tier: modelMeta.tier,
      free: modelMeta.free,
      priceLabel: modelMeta.priceLabel,
      size,
      ...(targetRel ? { path: targetRel, absPath: targetAbs, kind: writeRes ? writeRes.kind : 'created', bytes: writeRes ? writeRes.bytes : 0 } : {}),
      ...(first.url ? { imageUrl: first.url } : {}),
      autoFallbackToPaid: false,
    };
  } catch (err) {
    if (signal && signal.aborted) {
      return { ok: false, error: 'CANCELLED', detail: '图片生成已取消。', model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
    }
    if (timedOut || controller.signal.aborted) {
      return { ok: false, error: 'TIMEOUT', detail: '智谱图片生成超时。', model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
    }
    const msg = `${(err && err.message) || ''} ${(err && err.cause && err.cause.message) || ''}`.trim();
    if (/redirect/i.test(msg)) {
      return { ok: false, error: 'REDIRECT_BLOCKED', detail: '智谱生图接口拒绝重定向。', model: modelMeta.id, tier: modelMeta.tier, autoFallbackToPaid: false };
    }
    return {
      ok: false,
      error: 'NETWORK',
      detail: redactZhipuSecret(msg || '智谱生图请求失败。', apiKey),
      model: modelMeta.id,
      tier: modelMeta.tier,
      autoFallbackToPaid: false,
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      try { signal.removeEventListener('abort', onAbort); } catch (_) {}
    }
  }
}

module.exports = {
  DEFAULT_IMAGE_ENDPOINT,
  FREE_DRAFT_MODEL,
  DEFAULT_PAID_MODEL,
  ZHIPU_IMAGE_MODELS,
  ALLOWED_SIZES,
  getImageModelMeta,
  resolveImageModelSelection,
  buildPaidApprovalCard,
  generateImage,
};
