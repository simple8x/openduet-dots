'use strict';
// WR0 (lab): minimal local client for the Workroom bus. No dependency. HTTP to 127.0.0.1 only.
// StreamClient parses the room SSE stream and re-verifies every record it receives (seq continuity + prev hash chain):
// the consumer does not trust the transport either. Notes (ephemeral) are surfaced separately and carry no authority.
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function request({ port, host = '127.0.0.1', method, path, body, headers = {}, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    // All room RPCs are bounded; an incomplete response is an unknown transport outcome,
    // never evidence of refusal or absence of a committed start/event.
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) return reject(new Error('invalid room request timeout'));
    const raw = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const h = { ...headers, ...(raw ? { 'content-length': raw.length, ...(Buffer.isBuffer(body) ? {} : { 'content-type': 'application/json' }) } : {}) };
    let timer;
    const fail = (err) => { clearTimeout(timer); reject(err); };
    const reset = () => Object.assign(new Error('incomplete room response'), { code: 'ECONNRESET' });
    const r = http.request({ host, port, method, path, headers: h, agent: false }, (res) => {
      const b = [];
      res.on('aborted', () => fail(reset()));
      res.on('error', fail);
      res.on('close', () => { if (!res.complete) fail(reset()); });
      res.on('data', (d) => b.push(d)).on('end', () => {
        if (!res.complete) return fail(reset());
        clearTimeout(timer); const buf = Buffer.concat(b); let json;
        try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
        resolve({ status: res.statusCode, json, buf, headers: res.headers });
      });
    });
    timer = setTimeout(() => {
      const err = Object.assign(new Error('room response deadline exceeded'), { code: 'ETIMEDOUT' });
      fail(err); r.destroy(err);
    }, timeoutMs);
    r.on('error', fail);
    r.end(raw);
  });
}

class StreamClient extends EventEmitter {
  // opts: { port, room, auth: {authorization}|{cookie}, lastEventId: number|null, lastHash: string|null }
  constructor(opts) { super(); this.o = opts; this.lastSeq = opts.lastEventId ?? null; this.lastHash = opts.lastHash ?? null; this.req = null; this.closed = false; }
  start() {
    const headers = { accept: 'text/event-stream', ...this.o.auth };
    if (this.lastSeq !== null && this.lastSeq !== undefined) headers['last-event-id'] = String(this.lastSeq);
    this.req = http.request({ host: '127.0.0.1', port: this.o.port, method: 'GET', path: `/api/workroom/rooms/${this.o.room}/stream`, headers, agent: false }, (res) => {
      if (res.statusCode !== 200) { const b = []; res.on('data', (d) => b.push(d)).on('end', () => this.emit('refused', { status: res.statusCode, body: Buffer.concat(b).toString('utf8') })); return; }
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) { const frame = buf.slice(0, i); buf = buf.slice(i + 2); this.frame(frame); }
      });
      res.on('end', () => this.end('server_closed'));
      res.on('error', () => this.end('stream_error'));
    });
    this.req.on('error', (e) => this.end(`connect_error:${e.code || e.message}`));
    this.req.end();
    return this;
  }
  frame(frame) {
    let event = 'message'; let id = null; const data = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith(':')) continue;
      const k = line.indexOf(':'); const f = k < 0 ? line : line.slice(0, k); const v = k < 0 ? '' : line.slice(k + 1).replace(/^ /, '');
      if (f === 'event') event = v; else if (f === 'id') id = v; else if (f === 'data') data.push(v);
    }
    const text = data.join('\n');
    if (event === 'hello') return this.emit('hello', JSON.parse(text));
    if (event === 'note') return this.emit('note', JSON.parse(text));
    if (event === 'error') { this.emit('serverError', JSON.parse(text)); return this.end('server_error'); }
    if (event === 'hold') {
      // a held seq (uncertain record, never delivered): keeps seq continuity, the hash chain continues from the last commit
      const h = JSON.parse(text);
      if (String(h.seq) !== id || (this.lastSeq !== null && h.seq !== this.lastSeq + 1)) { this.emit('chainError', { got: h.seq, want: this.lastSeq === null ? null : this.lastSeq + 1 }); return this.end('chain_error'); }
      this.lastSeq = h.seq; return this.emit('hold', h);
    }
    if (event !== 'wr') return;
    const rec = JSON.parse(text);
    const hash = sha256(Buffer.from(`${text}\n`));
    // Chain check: consecutive seq and prev = hash of the previous record (when known).
    if (String(rec.seq) !== id || (this.lastSeq !== null && rec.seq !== this.lastSeq + 1) || (this.lastHash !== null && rec.prev !== this.lastHash)) {
      this.emit('chainError', { got: rec.seq, want: this.lastSeq === null ? null : this.lastSeq + 1 });
      return this.end('chain_error');
    }
    this.lastSeq = rec.seq; this.lastHash = hash;
    this.emit('record', rec, { hash, receivedAt: Date.now() });
  }
  end(why) { if (this.closed) return; this.closed = true; try { this.req?.destroy(); } catch { /* */ } this.emit('close', why); }
  close() { this.end('client_closed'); }
}

module.exports = { request, StreamClient, sha256 };
