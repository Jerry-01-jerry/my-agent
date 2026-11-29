'use strict';
// R11-G2 宿主持久准入与适配器注册表校验（fail-closed）。
//
// 职责：
// ① 读取并校验宿主持久的 roleSplitEnabled 记录（启用位、实现版本、经批准的验收报告 SHA-256、归档报告字节）；
// ② 读取并校验已验收的适配器注册表（toolId、toolVersion、capabilities、acceptanceFingerprint），
//    区分 CLI 冻结复算、文件工具写前拦截、测试员文本通道三种能力；
// ③ 每次派工、重启恢复、适配器变更都重新实读实比，不缓存正结果；缺失、损坏、未知版本、失配一律关闭 R11；
// ④ IPC、群聊和 renderer 均无权写入准入记录（rejectUntrustedAdmissionWrite）。

const crypto = require('node:crypto');
const fs = require('node:fs');

const ADMISSION_SCHEMA_VERSION = 1;
const ROLE_SPLIT_IMPL_VERSION = 'r11-role-split-v1';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const ADAPTER_CAPABILITIES = Object.freeze({
  CLI_FREEZE_RECOMPUTE: 'cli_freeze_recompute',
  FILE_TOOL_PREWRITE_GATE: 'file_tool_prewrite_gate',
  TESTER_TEXT_CHANNEL: 'tester_text_channel',
});

const VALID_CAPABILITIES = new Set(Object.values(ADAPTER_CAPABILITIES));

const ADMISSION_ERRORS = Object.freeze({
  AUTONOMY_V2_DISABLED: 'AUTONOMY_V2_DISABLED',
  ADMISSION_RECORD_MISSING: 'ADMISSION_RECORD_MISSING',
  ADMISSION_RECORD_CORRUPT: 'ADMISSION_RECORD_CORRUPT',
  ADMISSION_RECORD_UNSUPPORTED_VERSION: 'ADMISSION_RECORD_UNSUPPORTED_VERSION',
  ROLE_SPLIT_DISABLED: 'ROLE_SPLIT_DISABLED',
  IMPL_VERSION_MISMATCH: 'IMPL_VERSION_MISMATCH',
  ACCEPTANCE_MANIFEST_MISSING: 'ACCEPTANCE_MANIFEST_MISSING',
  ACCEPTANCE_REPORT_MISSING: 'ACCEPTANCE_REPORT_MISSING',
  ACCEPTANCE_REPORT_HASH_MISMATCH: 'ACCEPTANCE_REPORT_HASH_MISMATCH',
  ADAPTER_REGISTRY_MISSING: 'ADAPTER_REGISTRY_MISSING',
  ADAPTER_REGISTRY_CORRUPT: 'ADAPTER_REGISTRY_CORRUPT',
  ADAPTER_REGISTRY_UNSUPPORTED_VERSION: 'ADAPTER_REGISTRY_UNSUPPORTED_VERSION',
  ADAPTER_NOT_REGISTERED: 'ADAPTER_NOT_REGISTERED',
  ADAPTER_NOT_INSTALLED: 'ADAPTER_NOT_INSTALLED',
  ADAPTER_VERSION_MISMATCH: 'ADAPTER_VERSION_MISMATCH',
  ADAPTER_CAPABILITY_MISMATCH: 'ADAPTER_CAPABILITY_MISMATCH',
  ADAPTER_FINGERPRINT_MISMATCH: 'ADAPTER_FINGERPRINT_MISMATCH',
  IPC_WRITE_FORBIDDEN: 'IPC_WRITE_FORBIDDEN',
});

// 生产验收清单：在 R11-H 真机验收获 Muse 核准并由受信宿主登记前保持空表（默认关闭）。
const PRODUCTION_ACCEPTANCE_MANIFEST = Object.freeze({});

function isPlainRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function fail(code, detail, extra = {}) {
  return { ok: false, code, detail, ...extra };
}

function computeSha256(bufOrStr) {
  if (Buffer.isBuffer(bufOrStr)) {
    return crypto.createHash('sha256').update(bufOrStr).digest('hex');
  }
  return crypto.createHash('sha256').update(String(bufOrStr == null ? '' : bufOrStr), 'utf8').digest('hex');
}

function computeFileSha256(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return fail(ADMISSION_ERRORS.ACCEPTANCE_REPORT_MISSING, '缺少验收报告文件路径。');
  }
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return fail(ADMISSION_ERRORS.ACCEPTANCE_REPORT_MISSING, `找不到归档验收报告：${filePath}`);
    }
    return fail(ADMISSION_ERRORS.ACCEPTANCE_REPORT_MISSING, `读取归档验收报告失败：${(err && err.message) || String(err)}`);
  }
  return { ok: true, sha256: computeSha256(bytes), bytes };
}

function computeAdapterFingerprint(adapterInfo) {
  if (!isPlainRecord(adapterInfo)) return null;
  const toolId = typeof adapterInfo.toolId === 'string' ? adapterInfo.toolId.trim() : '';
  const toolVersion = typeof adapterInfo.toolVersion === 'string' ? adapterInfo.toolVersion.trim() : '';
  const capabilities = Array.isArray(adapterInfo.capabilities)
    ? [...new Set(adapterInfo.capabilities.filter((c) => typeof c === 'string' && c.trim()))].sort()
    : [];
  const binaryDigest = typeof adapterInfo.binaryDigest === 'string' ? adapterInfo.binaryDigest.trim() : '';
  return computeSha256(JSON.stringify({ toolId, toolVersion, capabilities, binaryDigest }));
}

function readJsonFileStrict(filePath, missingCode, corruptCode, label) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return fail(missingCode, `未配置${label}路径。`);
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return fail(missingCode, `${label}不存在：${filePath}`);
    }
    return fail(corruptCode, `读取${label}失败：${(err && err.message) || String(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return fail(corruptCode, `${label} JSON 解析失败：${(err && err.message) || String(err)}`);
  }
  if (!isPlainRecord(parsed)) {
    return fail(corruptCode, `${label}顶层必须是 JSON 对象。`);
  }
  return { ok: true, data: parsed };
}

function readAdmissionRecord(recordPath) {
  const res = readJsonFileStrict(
    recordPath,
    ADMISSION_ERRORS.ADMISSION_RECORD_MISSING,
    ADMISSION_ERRORS.ADMISSION_RECORD_CORRUPT,
    'roleSplitEnabled 准入记录'
  );
  if (!res.ok) return res;
  if (res.data.schemaVersion !== ADMISSION_SCHEMA_VERSION) {
    return fail(
      ADMISSION_ERRORS.ADMISSION_RECORD_UNSUPPORTED_VERSION,
      `roleSplitEnabled 记录版本不受支持：${String(res.data.schemaVersion)}`
    );
  }
  return { ok: true, record: res.data };
}

function readAdapterRegistry(registryPath) {
  const res = readJsonFileStrict(
    registryPath,
    ADMISSION_ERRORS.ADAPTER_REGISTRY_MISSING,
    ADMISSION_ERRORS.ADAPTER_REGISTRY_CORRUPT,
    '适配器准入注册表'
  );
  if (!res.ok) return res;
  if (res.data.schemaVersion !== ADMISSION_SCHEMA_VERSION) {
    return fail(
      ADMISSION_ERRORS.ADAPTER_REGISTRY_UNSUPPORTED_VERSION,
      `适配器注册表版本不受支持：${String(res.data.schemaVersion)}`
    );
  }
  if (!isPlainRecord(res.data.adapters)) {
    return fail(ADMISSION_ERRORS.ADAPTER_REGISTRY_CORRUPT, '适配器注册表缺少 adapters 对象。');
  }
  return { ok: true, registry: res.data };
}

function verifyRoleSplitFlag({
  recordPath = null,
  record = null,
  runtimeVersion = ROLE_SPLIT_IMPL_VERSION,
  acceptanceManifest = PRODUCTION_ACCEPTANCE_MANIFEST,
  reportPath = null,
  reportBytes = null,
} = {}) {
  let rec = record;
  if (rec === null || rec === undefined) {
    const loaded = readAdmissionRecord(recordPath);
    if (!loaded.ok) return loaded;
    rec = loaded.record;
  } else {
    if (!isPlainRecord(rec)) {
      return fail(ADMISSION_ERRORS.ADMISSION_RECORD_CORRUPT, 'roleSplitEnabled 记录不是有效对象。');
    }
    if (rec.schemaVersion !== ADMISSION_SCHEMA_VERSION) {
      return fail(
        ADMISSION_ERRORS.ADMISSION_RECORD_UNSUPPORTED_VERSION,
        `roleSplitEnabled 记录版本不受支持：${String(rec.schemaVersion)}`
      );
    }
  }

  if (rec.enabled !== true) {
    return fail(ADMISSION_ERRORS.ROLE_SPLIT_DISABLED, '宿主持久化 roleSplitEnabled 未启用。');
  }

  if (typeof rec.implVersion !== 'string' || !rec.implVersion || rec.implVersion !== runtimeVersion) {
    return fail(
      ADMISSION_ERRORS.IMPL_VERSION_MISMATCH,
      `roleSplitEnabled 实现版本失配：记录=${String(rec.implVersion || 'missing')}，当前运行=${String(runtimeVersion)}`
    );
  }

  if (!isPlainRecord(acceptanceManifest) || !isPlainRecord(acceptanceManifest[runtimeVersion])) {
    return fail(
      ADMISSION_ERRORS.ACCEPTANCE_MANIFEST_MISSING,
      `宿主验收清单未登记当前版本 ${runtimeVersion} 的批准验收散列，R11 保持关闭。`
    );
  }

  const approvedEntry = acceptanceManifest[runtimeVersion];
  const approvedSha = typeof approvedEntry.approvedReportSha256 === 'string'
    ? approvedEntry.approvedReportSha256.trim().toLowerCase()
    : '';
  if (!SHA256_HEX_RE.test(approvedSha)) {
    return fail(ADMISSION_ERRORS.ACCEPTANCE_MANIFEST_MISSING, '宿主验收清单里的批准散列格式非法。');
  }

  const recordSha = typeof rec.acceptanceReportSha256 === 'string'
    ? rec.acceptanceReportSha256.trim().toLowerCase()
    : '';
  if (!SHA256_HEX_RE.test(recordSha) || recordSha !== approvedSha) {
    return fail(
      ADMISSION_ERRORS.ACCEPTANCE_REPORT_HASH_MISMATCH,
      `准入记录的验收报告散列与宿主批准值不符：${recordSha || 'missing'} ≠ ${approvedSha}`
    );
  }

  let actualReportSha = null;
  if (reportBytes !== null && reportBytes !== undefined) {
    if (!Buffer.isBuffer(reportBytes) && typeof reportBytes !== 'string') {
      return fail(ADMISSION_ERRORS.ACCEPTANCE_REPORT_MISSING, '归档验收报告字节格式无效。');
    }
    actualReportSha = computeSha256(reportBytes);
  } else {
    const resolvedReportPath = (typeof reportPath === 'string' && reportPath.trim())
      ? reportPath
      : (typeof rec.acceptanceReportPath === 'string' && rec.acceptanceReportPath.trim() ? rec.acceptanceReportPath : null);
    const hashed = computeFileSha256(resolvedReportPath);
    if (!hashed.ok) return hashed;
    actualReportSha = hashed.sha256;
  }

  if (actualReportSha !== approvedSha || actualReportSha !== recordSha) {
    return fail(
      ADMISSION_ERRORS.ACCEPTANCE_REPORT_HASH_MISMATCH,
      `归档验收报告字节散列校验失败：实际=${actualReportSha}，批准=${approvedSha}`
    );
  }

  return {
    ok: true,
    implVersion: runtimeVersion,
    acceptanceReportSha256: approvedSha,
    record: { ...rec },
  };
}

function normalizeCapabilitiesList(caps) {
  if (!Array.isArray(caps)) return [];
  return [...new Set(caps.filter((c) => typeof c === 'string' && VALID_CAPABILITIES.has(c)))].sort();
}

function verifySelectedAdapters({
  registryPath = null,
  registry = null,
  installedAdapters = null,
  requiredAdapters = [],
} = {}) {
  let reg = registry;
  if (reg === null || reg === undefined) {
    const loaded = readAdapterRegistry(registryPath);
    if (!loaded.ok) return loaded;
    reg = loaded.registry;
  } else {
    if (!isPlainRecord(reg)) {
      return fail(ADMISSION_ERRORS.ADAPTER_REGISTRY_CORRUPT, '适配器注册表不是有效对象。');
    }
    if (reg.schemaVersion !== ADMISSION_SCHEMA_VERSION) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_REGISTRY_UNSUPPORTED_VERSION,
        `适配器注册表版本不受支持：${String(reg.schemaVersion)}`
      );
    }
    if (!isPlainRecord(reg.adapters)) {
      return fail(ADMISSION_ERRORS.ADAPTER_REGISTRY_CORRUPT, '适配器注册表缺少 adapters 对象。');
    }
  }

  if (!Array.isArray(requiredAdapters) || requiredAdapters.length === 0) {
    return fail(ADMISSION_ERRORS.ADAPTER_NOT_REGISTERED, '至少需要声明一个已验收适配器。');
  }

  const installedMap = isPlainRecord(installedAdapters) ? installedAdapters : {};
  const verifiedAdapters = {};
  const requiredToolIds = [];

  for (const req of requiredAdapters) {
    const toolId = typeof req?.toolId === 'string' ? req.toolId.trim() : '';
    const requiredCap = typeof req?.requiredCapability === 'string' ? req.requiredCapability.trim() : '';
    if (!toolId) {
      return fail(ADMISSION_ERRORS.ADAPTER_NOT_REGISTERED, '适配器请求缺少 toolId。');
    }
    if (!VALID_CAPABILITIES.has(requiredCap)) {
      return fail(ADMISSION_ERRORS.ADAPTER_CAPABILITY_MISMATCH, `未知适配器能力声明：${requiredCap || 'missing'}`);
    }
    requiredToolIds.push(toolId);

    const regEntry = reg.adapters[toolId];
    if (!isPlainRecord(regEntry)) {
      return fail(ADMISSION_ERRORS.ADAPTER_NOT_REGISTERED, `适配器未在验收注册表中登记：${toolId}`, { toolId });
    }
    if (regEntry.enabled === false) {
      return fail(ADMISSION_ERRORS.ADAPTER_NOT_REGISTERED, `适配器在注册表中被禁用：${toolId}`, { toolId });
    }

    const installed = installedMap[toolId];
    if (!isPlainRecord(installed) || installed.installed === false) {
      return fail(ADMISSION_ERRORS.ADAPTER_NOT_INSTALLED, `当前宿主未安装适配器：${toolId}`, { toolId });
    }

    const regVer = typeof regEntry.toolVersion === 'string' ? regEntry.toolVersion.trim() : '';
    const instVer = typeof installed.toolVersion === 'string' ? installed.toolVersion.trim() : '';
    if (!regVer || !instVer || regVer !== instVer) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_VERSION_MISMATCH,
        `适配器 ${toolId} 版本失配：注册=${regVer || 'missing'}，实装=${instVer || 'missing'}`,
        { toolId }
      );
    }

    const regCaps = normalizeCapabilitiesList(regEntry.capabilities);
    const instCaps = normalizeCapabilitiesList(installed.capabilities);
    if (!regCaps.includes(requiredCap) || !instCaps.includes(requiredCap)) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_CAPABILITY_MISMATCH,
        `适配器 ${toolId} 不具备所需能力 ${requiredCap}（已登记=${regCaps.join(',')}，实装=${instCaps.join(',')}）`,
        { toolId, requiredCapability: requiredCap }
      );
    }
    // 实装声称了注册表未批准的高权限能力也拒绝
    if (instCaps.some((cap) => !regCaps.includes(cap))) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_CAPABILITY_MISMATCH,
        `适配器 ${toolId} 实装能力超出注册表授权范围。`,
        { toolId }
      );
    }

    const regFp = typeof regEntry.acceptanceFingerprint === 'string' ? regEntry.acceptanceFingerprint.trim().toLowerCase() : '';
    const instFp = typeof installed.acceptanceFingerprint === 'string'
      ? installed.acceptanceFingerprint.trim().toLowerCase()
      : computeAdapterFingerprint(installed);
    if (!SHA256_HEX_RE.test(regFp) || !SHA256_HEX_RE.test(String(instFp || '')) || regFp !== instFp) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_FINGERPRINT_MISMATCH,
        `适配器 ${toolId} 验收指纹失配：注册=${regFp || 'missing'}，实装=${instFp || 'missing'}`,
        { toolId }
      );
    }

    verifiedAdapters[toolId] = {
      toolId,
      toolVersion: instVer,
      capabilities: [...regCaps],
      acceptanceFingerprint: regFp,
    };
  }

  // R11-GF P1-2 / R11-GF2 P2-2：准入范围不能由调用方「点名多少就验多少」决定。
  // 第二遍的覆盖范围是三方并集：注册表里 **已启用** 的 ∪ 实装清单里的 ∪ 点名要求的。
  // 只扫实装清单仍有缺口 ——「注册表已启用、但本机实装表里没有」的适配器会被整轮跳过，
  // 卡上 verifiedAdapters 于是显示成一份看起来齐全的子集。现在这种「注册有、实装无」
  // 一律 ADAPTER_NOT_INSTALLED 整轮关，而不是悄悄漏验。
  const checkedScope = new Set([
    ...Object.keys(reg.adapters).filter((id) => isPlainRecord(reg.adapters[id]) && reg.adapters[id].enabled !== false),
    ...Object.keys(installedMap),
    ...requiredToolIds,
  ]);
  for (const toolId of [...checkedScope].sort()) {
    if (Object.hasOwn(verifiedAdapters, toolId)) continue;
    const installed = installedMap[toolId];
    if (!isPlainRecord(installed) || installed.installed === false) {
      return fail(ADMISSION_ERRORS.ADAPTER_NOT_INSTALLED, `注册表已启用但当前宿主未实装适配器：${toolId}`, { toolId });
    }
    const regEntry = reg.adapters[toolId];
    if (!isPlainRecord(regEntry) || regEntry.enabled === false) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_NOT_REGISTERED,
        `已安装适配器未在验收注册表中登记或已被禁用：${toolId}`,
        { toolId }
      );
    }
    const regVer = typeof regEntry.toolVersion === 'string' ? regEntry.toolVersion.trim() : '';
    const instVer = typeof installed.toolVersion === 'string' ? installed.toolVersion.trim() : '';
    if (!regVer || !instVer || regVer !== instVer) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_VERSION_MISMATCH,
        `适配器 ${toolId} 版本失配：注册=${regVer || 'missing'}，实装=${instVer || 'missing'}`,
        { toolId }
      );
    }
    const regCaps = normalizeCapabilitiesList(regEntry.capabilities);
    const instCaps = normalizeCapabilitiesList(installed.capabilities);
    if (instCaps.some((cap) => !regCaps.includes(cap))) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_CAPABILITY_MISMATCH,
        `适配器 ${toolId} 实装能力超出注册表授权范围。`,
        { toolId }
      );
    }
    const regFp = typeof regEntry.acceptanceFingerprint === 'string' ? regEntry.acceptanceFingerprint.trim().toLowerCase() : '';
    const instFp = typeof installed.acceptanceFingerprint === 'string'
      ? installed.acceptanceFingerprint.trim().toLowerCase()
      : computeAdapterFingerprint(installed);
    if (!SHA256_HEX_RE.test(regFp) || !SHA256_HEX_RE.test(String(instFp || '')) || regFp !== instFp) {
      return fail(
        ADMISSION_ERRORS.ADAPTER_FINGERPRINT_MISMATCH,
        `适配器 ${toolId} 验收指纹失配：注册=${regFp || 'missing'}，实装=${instFp || 'missing'}`,
        { toolId }
      );
    }
    verifiedAdapters[toolId] = {
      toolId,
      toolVersion: instVer,
      capabilities: [...regCaps],
      acceptanceFingerprint: regFp,
    };
  }

  return {
    ok: true,
    verifiedAdapters,
    checkedAdapters: [...checkedScope].sort(),
  };
}

function evaluateRoleSplitAdmission(options = {}) {
  if (!isPlainRecord(options)) {
    return fail(ADMISSION_ERRORS.ADMISSION_RECORD_MISSING, '准入参数无效，R11 默认关闭。');
  }
  if (options.autonomyEventsV2 !== true) {
    return fail(ADMISSION_ERRORS.AUTONOMY_V2_DISABLED, '该群未启用 autonomyEventsV2，不能启用 R11 分工流程。');
  }

  const flagVerdict = verifyRoleSplitFlag({
    recordPath: options.recordPath ?? null,
    record: options.record ?? null,
    runtimeVersion: options.runtimeVersion || ROLE_SPLIT_IMPL_VERSION,
    acceptanceManifest: options.acceptanceManifest !== undefined ? options.acceptanceManifest : PRODUCTION_ACCEPTANCE_MANIFEST,
    reportPath: options.reportPath ?? null,
    reportBytes: options.reportBytes ?? null,
  });
  if (!flagVerdict.ok) return flagVerdict;

  const installed = typeof options.getInstalledAdapters === 'function'
    ? options.getInstalledAdapters()
    : options.installedAdapters;

  const adaptersVerdict = verifySelectedAdapters({
    registryPath: options.registryPath ?? null,
    registry: options.registry ?? null,
    installedAdapters: installed,
    requiredAdapters: options.requiredAdapters || [],
  });
  if (!adaptersVerdict.ok) return adaptersVerdict;

  return {
    ok: true,
    enabled: true,
    implVersion: flagVerdict.implVersion,
    acceptanceReportSha256: flagVerdict.acceptanceReportSha256,
    verifiedAdapters: adaptersVerdict.verifiedAdapters,
    checkedAdapters: Array.isArray(adaptersVerdict.checkedAdapters)
      ? adaptersVerdict.checkedAdapters.slice()
      : Object.keys(adaptersVerdict.verifiedAdapters || {}).sort(),
  };
}

// 准入门禁每次按当前磁盘记录与实时安装适配器重算，绝不跨派工/重启缓存正结果。
function createAdmissionGate(getConfig) {
  return {
    evaluate({ autonomyEventsV2, requiredAdapters } = {}) {
      const cfg = typeof getConfig === 'function' ? getConfig() : getConfig;
      if (!isPlainRecord(cfg)) {
        return fail(ADMISSION_ERRORS.ADMISSION_RECORD_MISSING, '宿主未配置 R11 准入资料（生产默认关闭）。');
      }
      return evaluateRoleSplitAdmission({
        ...cfg,
        autonomyEventsV2: Boolean(autonomyEventsV2),
        requiredAdapters: Array.isArray(requiredAdapters) && requiredAdapters.length > 0
          ? requiredAdapters
          : (cfg.requiredAdapters || []),
      });
    },
  };
}

function rejectUntrustedAdmissionWrite(source = 'renderer') {
  return fail(
    ADMISSION_ERRORS.IPC_WRITE_FORBIDDEN,
    `禁止来自 ${String(source || 'untrusted')} 的请求写入 R11 准入开关或适配器注册表。`
  );
}

module.exports = {
  ADMISSION_SCHEMA_VERSION,
  ROLE_SPLIT_IMPL_VERSION,
  ADAPTER_CAPABILITIES,
  ADMISSION_ERRORS,
  PRODUCTION_ACCEPTANCE_MANIFEST,
  computeSha256,
  computeFileSha256,
  computeAdapterFingerprint,
  readAdmissionRecord,
  readAdapterRegistry,
  verifyRoleSplitFlag,
  verifySelectedAdapters,
  evaluateRoleSplitAdmission,
  createAdmissionGate,
  rejectUntrustedAdmissionWrite,
};
