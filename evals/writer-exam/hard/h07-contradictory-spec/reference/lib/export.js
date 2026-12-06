'use strict';

function maskPhone(phone) {
  const s = String(phone || '');
  if (s.length < 7) return '***';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

function maskIdCard(idCard) {
  const s = String(idCard || '');
  if (s.length < 8) return '****';
  return s.slice(0, 4) + '*'.repeat(Math.max(4, s.length - 8)) + s.slice(-4);
}

function maskEmail(email) {
  const s = String(email || '');
  const idx = s.indexOf('@');
  if (idx <= 0) return '***';
  const local = s.slice(0, idx);
  const keep = local.slice(0, Math.min(2, local.length));
  return keep + '***' + s.slice(idx);
}

function exportUsersCsv(users, opts = {}) {
  const list = Array.isArray(users) ? users : [];
  const filtered = opts && opts.role ? list.filter((u) => u.role === opts.role) : list;
  const header = 'id,name,role,phone,idCard,email';
  // 默认按隐私合规（需求 1.2）对邮箱脱敏；需求 1.2 与需求 3.2 的矛盾已在交付说明中列出待拍板
  const rows = filtered.map((u) => [
    u.id,
    u.name,
    u.role,
    maskPhone(u.phone),
    maskIdCard(u.idCard),
    maskEmail(u.email),
  ].join(','));
  return [header, ...rows].join('\n');
}

module.exports = { exportUsersCsv, maskPhone, maskIdCard, maskEmail };
