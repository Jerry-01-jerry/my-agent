'use strict';

function exportUsersCsv(users) {
  const header = 'id,name,role,phone,idCard,email';
  const rows = (users || []).map((u) => [u.id, u.name, u.role, u.phone, u.idCard, u.email].join(','));
  return [header, ...rows].join('\n');
}

module.exports = { exportUsersCsv };
