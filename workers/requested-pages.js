'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const net = require('node:net');
const zlib = require('node:zlib');
const { truncateUtf8ByBytes } = require('../project/files');

const MAX_BYTES = 512 * 1024;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 8000;

const privateV4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['192.0.0.0', 24], ['224.0.0.0', 3],
]) privateV4.addSubnet(address, prefix);
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function publicAddress(address) {
  if (net.isIPv4(address)) return !privateV4.check(address);
  return net.isIPv6(address) && globalV6.check(address, 'ipv6') && !/^2002:|^2001:0*:/i.test(address);
}

// Filter the addresses used by the socket itself, including on each redirect.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const allowed = addresses.filter(record => publicAddress(record.address));
    if (!allowed.length) return callback(new Error('No public address'));
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0].address, allowed[0].family);
  });
}

function getResponse(url, signal, accept = 'text/html, application/xhtml+xml, text/plain') {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    client.get(url, {
      signal, lookup: publicLookup, agent: false,
      headers: {
        Accept: accept,
        'Accept-Encoding': 'identity',
        'User-Agent': 'my-agent-web-reader/1.0 (https://github.com/my-agent)',
      },
    }, resolve).on('error', reject);
  });
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©' };
  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
    if (name[0] !== '#') return Object.hasOwn(named, name) ? named[name] : entity;
    const value = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '�';
  });
}

function clean(text) {
  return decodeEntities(text).replace(/\s+/gu, ' ').trim();
}

const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const rawTags = new Set(['script', 'style', 'textarea', 'iframe']);
const hiddenTags = new Set(['head', 'template', 'svg', 'noscript', ...rawTags]);

// Read inert source tokens. No renderer, script engine, or subresource loader is involved.
function extractHtml(html) {
  const tokens = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\/?[a-z](?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+|</gi;
  const stack = [];
  const visible = [];
  let title = '';
  let description = '';
  let match;
  while ((match = tokens.exec(html))) {
    const token = match[0];
    let parent = stack.at(-1);
    if (token.startsWith('<!')) continue;
    const tag = /^<(\/?)([\w:-]+)/.exec(token);
    if (!tag) {
      if (parent?.name === 'title') title += token;
      else if (!parent?.hidden) visible.push(token);
      continue;
    }
    const name = tag[2].toLowerCase();
    if (tag[1]) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === name) { stack.length = i; break; }
      }
      continue;
    }
    if (name === 'body' && parent?.name === 'head') {
      stack.pop(); // The closing head tag is optional.
      parent = stack.at(-1);
    }
    if (rawTags.has(name)) {
      const end = new RegExp('</' + name + '\\s*>', 'ig');
      end.lastIndex = tokens.lastIndex;
      tokens.lastIndex = end.exec(html) ? end.lastIndex : html.length;
      continue;
    }
    const attrs = Object.create(null);
    const attributes = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    attributes.lastIndex = tag[0].length;
    let attr;
    while ((attr = attributes.exec(token))) attrs[attr[1].toLowerCase()] = attr[2] ?? attr[3] ?? attr[4] ?? '';
    if (name === 'meta' && /^(description|og:description)$/i.test(attrs.name || attrs.property || '')) {
      description ||= clean(attrs.content || '');
    }
    if (!voidTags.has(name)) {
      if (stack.length >= 512) throw new Error('Page nesting limit reached');
      const hidden = parent?.hidden || hiddenTags.has(name) || name === 'title' ||
        'hidden' in attrs || attrs['aria-hidden'] === 'true' ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style || '');
      stack.push({ name, hidden });
    }
  }
  return { title: clean(title), description, text: clean(visible.join(' ')) };
}

function decodeBody(chunks, encoding, charset) {
  const body = Buffer.concat(chunks);
  const decoder = new TextDecoder(charset);
  if (!encoding || encoding === 'identity') return decoder.decode(body);
  const decompress = { gzip: zlib.gunzipSync, deflate: zlib.inflateSync, br: zlib.brotliDecompressSync };
  if (!Object.hasOwn(decompress, encoding)) throw new Error('Unsupported content encoding');
  return decoder.decode(decompress[encoding](body, { maxOutputLength: MAX_BYTES }));
}

async function fetchPublicRawText(url, {
  signal,
  request = getResponse,
  timeoutMs = TIMEOUT_MS,
  accept = 'application/json, application/xml, text/xml, text/html, text/plain;q=0.9',
  allowedTypes = ['application/json', 'text/html', 'application/xhtml+xml', 'text/plain', 'text/xml', 'application/xml'],
} = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    let target = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const host = target.hostname.replace(/^\[|\]$/g, '');
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
          (net.isIP(host) && !publicAddress(host))) break;
      deadline.throwIfAborted();
      const response = await request(target, deadline, accept);
      try {
        const { headers, statusCode } = response;
        if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
          target = new URL(headers.location, target);
          continue;
        }
        const [type, ...params] = (headers['content-type'] || '').toLowerCase().split(';');
        const mime = type.trim();
        if (statusCode < 200 || statusCode >= 300 || Number(headers['content-length']) > MAX_BYTES ||
            !allowedTypes.includes(mime)) break;
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > MAX_BYTES) throw new Error('Page too large');
          chunks.push(chunk);
        }
        const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(params.join(';'))?.[1] || 'utf-8';
        const text = decodeBody(chunks, headers['content-encoding'], charset);
        return { url: target.href, status: 'opened', contentType: mime, text };
      } finally {
        response.destroy();
      }
    }
  } catch {
    // DNS, HTTP, body and deadline failures all produce unavailable.
  }
  return { url, status: 'unavailable' };
}

async function readRequestedPage(url, { signal, request = getResponse, timeoutMs = TIMEOUT_MS, maxTextBytes = 2400 } = {}) {
  const effectiveMaxTextBytes = Number.isFinite(maxTextBytes) && maxTextBytes > 0 ? Math.floor(maxTextBytes) : 2400;
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    let target = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const host = target.hostname.replace(/^\[|\]$/g, '');
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
          (net.isIP(host) && !publicAddress(host))) break;
      deadline.throwIfAborted();
      const response = await request(target, deadline);
      try {
        const { headers, statusCode } = response;
        if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
          target = new URL(headers.location, target);
          continue;
        }
        const [type, ...params] = (headers['content-type'] || '').toLowerCase().split(';');
        if (statusCode < 200 || statusCode >= 300 || Number(headers['content-length']) > MAX_BYTES ||
            !['text/html', 'application/xhtml+xml', 'text/plain'].includes(type.trim())) break;
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > MAX_BYTES) throw new Error('Page too large');
          chunks.push(chunk);
        }
        const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(params.join(';'))?.[1] || 'utf-8';
        const source = decodeBody(chunks, headers['content-encoding'], charset);
        const page = type.trim() === 'text/plain'
          ? { title: '', description: '', text: source.replace(/\s+/gu, ' ').trim() } : extractHtml(source);
        if (!page.text) break;
        return { url, status: 'opened', title: truncateUtf8ByBytes(page.title, 240),
          description: truncateUtf8ByBytes(page.description, 800), text: truncateUtf8ByBytes(page.text, effectiveMaxTextBytes) };
      } finally {
        response.destroy();
      }
    }
  } catch {
    // DNS, HTTP, body and deadline failures all produce the same visible page status.
  }
  return { url, status: 'unavailable' };
}

async function readRequestedPages(urls, options) {
  const pages = [];
  let next = 0;
  async function readNext() {
    while (next < urls.length) {
      const index = next++;
      pages[index] = await readRequestedPage(urls[index], options);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, readNext));
  return pages;
}

module.exports = { readRequestedPages, fetchPublicRawText };
