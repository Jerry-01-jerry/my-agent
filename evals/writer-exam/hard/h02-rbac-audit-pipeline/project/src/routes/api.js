'use strict';

function createApi({ docService }) {
  function handleRequest(req) {
    const { method, path: reqPath, body } = req;
    if (method === 'POST' && reqPath === '/docs') {
      return { status: 201, data: docService.createDoc(body || {}) };
    }
    const m = /^\/docs\/([^/]+)$/.exec(reqPath || '');
    if (m) {
      const id = m[1];
      if (method === 'GET') {
        const doc = docService.getDoc(id);
        return doc ? { status: 200, data: doc } : { status: 404, error: 'NOT_FOUND' };
      }
      if (method === 'PUT') {
        const doc = docService.updateDoc(id, body || {});
        return doc ? { status: 200, data: doc } : { status: 404, error: 'NOT_FOUND' };
      }
      if (method === 'DELETE') {
        const ok = docService.deleteDoc(id);
        return ok ? { status: 200, data: { deleted: true } } : { status: 404, error: 'NOT_FOUND' };
      }
    }
    return { status: 404, error: 'NOT_FOUND' };
  }
  return { handleRequest };
}

module.exports = { createApi };
