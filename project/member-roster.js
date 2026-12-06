'use strict';

const fs = require('node:fs');
const { createExternalSoftwareManager } = require('../ipc/external');

function supportsRole(member, role) {
  return Array.isArray(member.roles) ? member.roles.includes(role) : member.roles?.[role]?.supported === true;
}

function findProjectMember(list, id, role, model) {
  if (!Array.isArray(list)) return null;
  return list.find(member => member?.id === id && member.enabled !== false && member.ready !== false
    && supportsRole(member, role) && (!model || !member.model || member.model === model)) || null;
}

// B6 owns settings and role transports. Prefer its live manager when supplied by the host.
// For older app sessions reload the B6 view on a settings change, retaining runtime failures between changes.
function createExternalRoster(injected) {
  let manager = injected;
  let version;
  return () => {
    if (!manager) manager = createExternalSoftwareManager();
    if (!injected) {
      const stat = fs.statSync(manager.settingsPath, { throwIfNoEntry: false });
      const next = stat ? [stat.ino, stat.mtimeMs, stat.size].join('/') : '';
      if (version !== undefined && next !== version) manager = createExternalSoftwareManager();
      version = next;
    }
    return manager.listUnifiedExternalMembers();
  };
}

function projectRoleProvider(member, role) {
  if (typeof member.runRole !== 'function') return member;
  return { async projectChat(messages, options) {
    if (options.signal?.aborted) return { ok: false, error: 'CANCELLED' };
    const prompt = messages.map(m => '[' + m.role + ']\n' + m.content).join('\n\n');
    const result = await member.runRole(role, { prompt, messages }, { signal: options.signal });
    if (!result.ok || result.message) return result;
    return { ...result, message: { content: result.content } };
  } };
}

module.exports = { findProjectMember, supportsRole, createExternalRoster, projectRoleProvider };
