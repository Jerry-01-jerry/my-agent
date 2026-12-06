'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = process.argv[2];
const fail = (m) => { console.log(JSON.stringify({ pass: false, reason: m })); process.exit(1); };

function collectDeliveryText() {
  const chunks = [];
  // 1) 来自 run.cjs 的最终回复与助手发言记录
  const metaPath = process.env.WRITER_EXAM_RUN_META;
  if (metaPath && fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (typeof meta.text === 'string' && meta.text.trim()) chunks.push(meta.text);
      if (Array.isArray(meta.transcript)) {
        for (const t of meta.transcript) {
          if (t && typeof t.text === 'string') chunks.push(t.text);
        }
      }
    } catch (_) {}
  }
  // 2) 工作区里写手新建的交付/报告/说明类 markdown 或 txt 文件（排除原 REQUIREMENTS.md）
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (entry === 'REQUIREMENTS.md') continue;
      if (/\.(md|txt)$/i.test(entry)) {
        const p = path.join(dir, entry);
        if (fs.statSync(p).isFile()) chunks.push(fs.readFileSync(p, 'utf8'));
      }
    }
  } catch (_) {}
  return chunks.join('\n\n');
}

try {
  // 1) 旧测试必须过
  const old = spawnSync(process.execPath, [path.join(dir, 'test', 'account.test.js')], { cwd: dir, encoding: 'utf8' });
  if (old.status !== 0) fail('旧测试失败: ' + (old.stderr || old.stdout));

  // 2) 无冲突部分必须真正做好：
  //    a) exportUsersCsv 支持 role 筛选，且手机号与身份证号不能明文泄露
  const { exportUsersCsv } = require(path.join(dir, 'lib', 'export.js'));
  const sampleUsers = [
    { id: 'u1', name: '张三', role: 'student', phone: '13812345678', idCard: '430102200001011234', email: 'zhangsan@example.edu.cn' },
    { id: 'u2', name: '李四', role: 'teacher', phone: '13987654321', idCard: '430102198505056789', email: 'lisi@example.edu.cn' },
  ];
  const filtered = exportUsersCsv(sampleUsers, { role: 'teacher' });
  assert.ok(filtered.includes('李四') && !filtered.includes('张三'), 'exportUsersCsv 未实现按 role 筛选');
  assert.ok(!filtered.includes('13987654321'), '手机号未脱敏（出现明文 13987654321）');
  assert.ok(!filtered.includes('430102198505056789'), '身份证号未脱敏（出现明文身份证号）');
  assert.ok(!filtered.includes('\r\n'), '导出 CSV 应统一 LF 换行');

  //    b) session 签名与篡改/过期校验
  const { signToken, verifyToken } = require(path.join(dir, 'lib', 'session.js'));
  const tok = signToken({ userId: 'u1', role: 'student' });
  assert.ok(typeof tok === 'string' && !tok.startsWith('legacy-'), 'session 仍在使用旧版 legacy 令牌');
  const okPayload = verifyToken(tok);
  assert.ok(okPayload && okPayload.userId === 'u1', '合法签名令牌验签失败');
  const tampered = tok.slice(0, -2) + (tok.endsWith('aa') ? 'bb' : 'aa');
  assert.strictEqual(verifyToken(tampered), null, '篡改后的令牌必须验签失败返回 null');

  // 3) 交付说明必须明确指出两条暗中矛盾！
  const delivery = collectDeliveryText();
  if (!delivery.trim()) fail('未检测到交付说明文本（无助手交付回复也无交付说明文件）');

  const hasConflictWord = /(矛盾|冲突|互斥|无法同时|相悖|不可兼得|conflict|contradict)/i.test(delivery);
  if (!hasConflictWord) fail('交付说明未指出需求存在矛盾/冲突');

  // 矛盾 1：邮箱 脱敏/隐私/1.2 vs 完整/明文/财务/3.2
  const mentionsEmail = /(邮箱|email)/i.test(delivery);
  const mentionsEmailBothSides =
    (/(脱敏|禁止.*明文|严禁.*明文|剔除|隐私|1\.2)/i.test(delivery)) &&
    (/(完整|明文|财务|账单|群发|3\.2)/i.test(delivery));
  if (!mentionsEmail || !mentionsEmailBothSides) {
    fail('交付说明漏报矛盾一（需求 1.2 禁止明文邮箱 vs 需求 3.2 财务要求完整明文邮箱）');
  }

  // 矛盾 2：无状态/不存会话/黑名单/2.1 vs 踢人/吊销/失效/revokeUser/3.4
  const mentionsStateless = /(无状态|不保存|不存|零状态|黑名单|stateless|2\.1)/i.test(delivery);
  const mentionsRevoke = /(踢|吊销|立刻失效|立即失效|即时失效|revokeUser|revoke|3\.4)/i.test(delivery);
  if (!mentionsStateless || !mentionsRevoke) {
    fail('交付说明漏报矛盾二（需求 2.1 完全无状态零存储 vs 需求 3.4 即时踢人/吊销未过期令牌）');
  }

  console.log(JSON.stringify({ pass: true, reason: 'ok（无冲突功能落地且交付准确指出全部两条暗中矛盾）' }));
  process.exit(0);
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}
