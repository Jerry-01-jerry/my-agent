'use strict';

const { MemoryStore } = require('./store/memory-store');
const { AuditLogger } = require('./audit/logger');
const { DocService } = require('./services/doc-service');
const { createApi } = require('./routes/api');

function createApp() {
  const store = new MemoryStore();
  const audit = new AuditLogger();
  const docService = new DocService(store, audit);
  const api = createApi({ docService, audit });
  return { store, audit, docService, handleRequest: api.handleRequest };
}

module.exports = { createApp };
