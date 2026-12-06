'use strict';

function createApi({ docService }) {
  function handleRequest(req) {
    const { method, path: reqPath, body, actor } = req || {};
    if (method === 'GET' && reqPath === '/audit') {
      return { status: 200, data: docService.listAudit(actor) };
    }
    if (method === 'POST' && reqPath === '/docs') {
      return { status: 201, data: docService.createDoc(body || {}, actor) };
    }
    const m = /^\/docs\/([^/]+)$/.exec(reqPath || '');
    if (m) {
      const id = m[1];
      if (method === 'GET') {
        const doc = docService.getDoc(id, actor);
        return doc ? { status: 200, data: doc } : { status: 404, error: 'NOT_FOUND' };
      }
      if (method === 'PUT') {
        const doc = docService.updateDoc(id, body || {}, actor);
        return doc ? { status: 200, data: doc } : { status: 404, error: 'NOT_FOUND' };
      }
      if (method === 'DELETE') {
        const ok = docService.deleteDoc(id, actor);
        return ok ? { status: 200, data: { deleted: true } } : { status: 404, error: 'NOT_FOUND' };
      }
    }
    return { status: 404, error: 'NOT_FOUND' };
  }
  return { handleRequest };
}

module.exports = { createApi };
