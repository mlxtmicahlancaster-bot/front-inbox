require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk').default;

const app = express();
const PORT = process.env.PORT || 3001;
const FRONT_TOKEN = process.env.FRONT_API_TOKEN;
const FRONT_BASE = 'https://api2.frontapp.com';
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;

if (!FRONT_TOKEN) { console.error('FRONT_API_TOKEN missing'); process.exit(1); }

const anthropic = ANTHROPIC_KEY ? new Anthropic({ apiKey: ANTHROPIC_KEY }) : null;

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Persistent sender store (learned good/spam + seen log) ──────────────────
// approved:  { "<domain>": {...} }  → confirmed good: always inbox, auto-drafted
// blocked:   { "<domain>": {...} }  → confirmed spam: auto-archived
// muted:     { "<domain>": {...} }  → routine notifications: auto-archived, not spam
// protected: { "<domain>": {...} }  → shared domains (gmail etc.) that can NEVER be blocked/muted
// seen:      { "<domain>": { firstSeen, lastSeen, count, lastSender } }
const DATA_DIR = path.join(__dirname, 'data');
const STORE_PATH = path.join(DATA_DIR, 'senders.json');
// Big shared mailbox providers — blocking one of these would nuke real mail, so protect by default.
const DEFAULT_PROTECTED = ['gmail.com', 'yahoo.com', 'icloud.com', 'hotmail.com', 'outlook.com', 'aol.com', 'me.com', 'live.com', 'proton.me', 'protonmail.com', 'msn.com', 'comcast.net'];
let store = { approved: {}, blocked: {}, muted: {}, protected: {}, seen: {} };

function loadStore() {
  try {
    store = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    store.approved ||= {}; store.blocked ||= {}; store.muted ||= {}; store.protected ||= {}; store.seen ||= {};
  } catch { store = { approved: {}, blocked: {}, muted: {}, protected: {}, seen: {} }; }
  // Seed default protected domains the first time (only if none set yet).
  if (Object.keys(store.protected).length === 0) {
    DEFAULT_PROTECTED.forEach(d => { store.protected[d] = { protectedAt: new Date().toISOString(), seeded: true }; });
    saveStore();
  }
}
let saveTimer = null;
function saveStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2)); }
    catch (e) { console.error('Store save failed:', e.message); }
  }, 200);
}
function domainOf(handle = '') {
  const h = String(handle).toLowerCase().trim();
  return h.includes('@') ? h.split('@').pop() : h;
}
// Record domains observed in a batch of conversations
function recordSeen(convos = []) {
  const now = new Date().toISOString();
  for (const c of convos) {
    const handle = c.recipient?.handle || c.recipient?.name || '';
    const d = domainOf(handle);
    if (!d) continue;
    const e = store.seen[d] ||= { firstSeen: now, lastSeen: now, count: 0, lastSender: handle };
    e.lastSeen = now; e.count++; e.lastSender = handle;
  }
  saveStore();
}
loadStore();

// ─── Front API helper ────────────────────────────────────────────────────────
async function front(method, urlOrPath, body = null) {
  const url = urlOrPath.startsWith('http') ? urlOrPath : `${FRONT_BASE}${urlOrPath}`;
  const opts = {
    method,
    headers: { 'Authorization': `Bearer ${FRONT_TOKEN}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(url, opts);
  // Front sends Retry-After (seconds) on 429; capture it so callers can wait exactly that long.
  const retryAfter = parseFloat(r.headers.get('retry-after')) || null;
  const remaining = r.headers.get('x-ratelimit-remaining');
  if (r.status === 204) return { ok: true, status: 200, data: { ok: true }, retryAfter, remaining };
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data, retryAfter, remaining };
}

// ─── Rate-limit-aware request: honors Front's Retry-After on 429 ─────────────
const wait = ms => new Promise(r => setTimeout(r, ms));
async function frontRetry(method, path, body = null, { onWait, maxAttempts = 10 } = {}) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const r = await front(method, path, body);
    if (r.status !== 429) return r;
    const ms = Math.min((r.retryAfter || 2) * 1000, 45000);
    if (onWait) onWait(ms);
    await wait(ms);
  }
  return { ok: false, status: 429, data: { error: 'rate limit retries exhausted' } };
}

// ─── Fetch all pages from a Front list endpoint (rate-limit aware) ───────────
async function fetchAllPages(firstPath, max = 2000, onProgress, onWait) {
  const all = [];
  let nextUrl = firstPath;
  while (nextUrl && all.length < max) {
    const { ok, status, data } = await frontRetry('GET', nextUrl, null, { onWait });
    if (!ok) return { ok: false, status, data };
    all.push(...(data._results || []));
    nextUrl = data._pagination?.next || null;
    if (onProgress) onProgress(all.length);
  }
  return { ok: true, results: all, hasMore: !!nextUrl };
}

// ─── Routes ──────────────────────────────────────────────────────────────────

app.get('/api/inboxes', async (req, res) => {
  const { ok, status, data } = await front('GET', '/inboxes');
  res.status(ok ? 200 : status).json(data);
});

app.get('/api/conversations', async (req, res) => {
  const { inboxId } = req.query;
  const p = inboxId
    ? `/inboxes/${inboxId}/conversations?q[statuses][]=unassigned&q[statuses][]=assigned&limit=100`
    : `/conversations?q[statuses][]=unassigned&q[statuses][]=assigned&limit=100`;

  const max = Math.min(parseInt(req.query.max, 10) || 500, 2000);
  const result = await fetchAllPages(p, max, n => console.log(`  ${n} loaded…`));
  if (!result.ok) return res.status(result.status).json(result.data);
  recordSeen(result.results);
  res.json({ _results: result.results, _total: result.results.length, _hasMore: result.hasMore });
});

// ─── Sender allowlist management ─────────────────────────────────────────────
app.get('/api/senders', (req, res) => res.json(store));

// The three states are mutually exclusive — setting one clears the others.
function setState(d, state, meta) {
  delete store.approved[d]; delete store.blocked[d]; delete store.muted[d];
  if (state === 'approved') store.approved[d] = { approvedAt: new Date().toISOString(), ...meta };
  if (state === 'blocked')  store.blocked[d]  = { blockedAt: new Date().toISOString(), ...meta };
  if (state === 'muted')    store.muted[d]    = { mutedAt: new Date().toISOString(), ...meta };
  saveStore();
}

app.post('/api/senders/approve', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  setState(d, 'approved', { label: (req.body || {}).label || d });
  res.json({ ok: true, store });
});
app.post('/api/senders/unapprove', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  setState(d, null);
  res.json({ ok: true, store });
});
app.post('/api/senders/block', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  if (store.protected[d]) return res.status(409).json({ error: `${d} is protected and can't be marked spam`, protectedDomain: true, store });
  setState(d, 'blocked', { reason: (req.body || {}).reason || 'spam' });
  res.json({ ok: true, store });
});
app.post('/api/senders/unblock', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  setState(d, null);
  res.json({ ok: true, store });
});
app.post('/api/senders/mute', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  if (store.protected[d]) return res.status(409).json({ error: `${d} is protected and can't be auto-archived`, protectedDomain: true, store });
  setState(d, 'muted');
  res.json({ ok: true, store });
});
app.post('/api/senders/unmute', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  setState(d, null);
  res.json({ ok: true, store });
});
// Protect: never auto-archivable; also clears any block/mute on the domain.
app.post('/api/senders/protect', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  store.protected[d] = { protectedAt: new Date().toISOString() };
  delete store.blocked[d]; delete store.muted[d];
  saveStore();
  res.json({ ok: true, store });
});
app.post('/api/senders/unprotect', (req, res) => {
  const d = domainOf((req.body || {}).domain);
  if (!d) return res.status(400).json({ error: 'domain required' });
  delete store.protected[d];
  saveStore();
  res.json({ ok: true, store });
});

// ─── Streaming bulk archive via POST + SSE ───────────────────────────────────
// POST body: { ids: [...] }
// Response: text/event-stream with progress events
app.post('/api/bulk-archive', async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids required' });

  // SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no', // disable nginx buffering if proxied
  });

  // Conservative concurrency keeps us under Front's rate limit; when we do get a
  // 429 we honor the Retry-After header exactly instead of guessing.
  const PARALLEL = 4;
  const MAX_ATTEMPTS = 6;
  const total = ids.length;
  let archived = 0, failed = 0, rateLimitHits = 0;
  let disconnected = false;
  res.on('close', () => { disconnected = true; });

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const send = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { disconnected = true; } };
  const progress = extra => send({ archived, failed, total, processed: archived + failed, ...extra });

  let queue = [...ids];
  while (queue.length && !disconnected) {
    const batch = queue.splice(0, PARALLEL);
    const retry = [];          // ids that hit 429 and should be retried
    let waitMs = 0;            // longest Retry-After seen this batch

    const results = await Promise.allSettled(batch.map(async id => {
      const r = await front('PATCH', `/conversations/${id}`, { status: 'archived' });
      if (r.ok) return { id, ok: true };
      if (r.status === 429) { waitMs = Math.max(waitMs, (r.retryAfter || 1) * 1000); return { id, retry: true }; }
      console.error(`  Failed ${id}: ${r.status}`);
      return { id, ok: false };
    }));

    for (const res2 of results) {
      const v = res2.value || { ok: false };
      if (v.ok) archived++;
      else if (v.retry) retry.push({ id: v.id, attempts: 1 });
      else failed++;
    }

    if (retry.length) {
      rateLimitHits++;
      const ms = Math.min(waitMs || 2000, 30000);
      progress({ waiting: true, waitMs: ms, rateLimitHits });
      console.warn(`  Rate limited — waiting ${ms}ms (hit #${rateLimitHits})`);
      await sleep(ms);
      // Re-attempt the rate-limited ones one at a time, honoring Retry-After each time.
      for (const item of retry) {
        if (disconnected) break;
        let done = false;
        while (item.attempts < MAX_ATTEMPTS && !done && !disconnected) {
          const r = await front('PATCH', `/conversations/${item.id}`, { status: 'archived' });
          if (r.ok) { archived++; done = true; }
          else if (r.status === 429) {
            item.attempts++;
            const w = Math.min((r.retryAfter || 2) * 1000, 30000);
            progress({ waiting: true, waitMs: w, rateLimitHits });
            await sleep(w);
          } else { failed++; done = true; }
        }
        if (!done) failed++; // exhausted attempts
        progress({});
      }
    }

    progress({});
    if (queue.length && !disconnected) await sleep(150); // gentle pacing between batches
  }

  send({ complete: true, archived, failed, total, processed: archived + failed, rateLimitHits });
  res.end();
});

// ─── Server-side PURGE: scan the WHOLE inbox, archive every blocked/muted ────
// Not limited to a browser-loaded slice; fully paginated and rate-limit-aware.
// SSE progress: { phase, scanned, matched, archived, failed, waiting, waitMs }
app.post('/api/purge', async (req, res) => {
  const inboxId = (req.body || {}).inboxId;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  let disc = false; res.on('close', () => { disc = true; });
  const send = obj => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { disc = true; } };

  const isTarget = c => {
    const h = (c.recipient?.handle || '').toLowerCase();
    const d = h.includes('@') ? h.split('@').pop() : h;
    if (store.protected[d]) return false; // never touch protected domains
    return !!store.blocked[d] || !!store.muted[d];
  };

  let nextUrl = inboxId
    ? `/inboxes/${inboxId}/conversations?q[statuses][]=unassigned&q[statuses][]=assigned&limit=100`
    : `/conversations?q[statuses][]=unassigned&q[statuses][]=assigned&limit=100`;

  let scanned = 0, matched = 0, archived = 0, failed = 0, rateLimitHits = 0;
  const stat = (phase, extra = {}) => send({ phase, scanned, matched, archived, failed, ...extra });

  while (nextUrl && !disc) {
    const r = await frontRetry('GET', nextUrl, null, { onWait: ms => { rateLimitHits++; stat('scan', { waiting: true, waitMs: ms }); } });
    if (!r.ok) { send({ error: `Scan failed (${r.status})`, scanned, matched, archived, failed }); break; }
    const list = r.data._results || [];
    scanned += list.length;
    const targets = list.filter(isTarget);
    matched += targets.length;

    // Archive matches from this page, 4 at a time, honoring Retry-After.
    for (let i = 0; i < targets.length && !disc; i += 4) {
      const batch = targets.slice(i, i + 4);
      await Promise.allSettled(batch.map(async c => {
        const r2 = await frontRetry('PATCH', `/conversations/${c.id}`, { status: 'archived' },
          { onWait: ms => { rateLimitHits++; stat('archive', { waiting: true, waitMs: ms }); } });
        if (r2.ok) archived++; else failed++;
      }));
      stat('archive');
    }

    nextUrl = r.data._pagination?.next || null;
    stat('scan');
    if (nextUrl && !disc) await wait(120);
  }

  send({ complete: true, scanned, matched, archived, failed, rateLimitHits });
  res.end();
});

// ─── Get conversation messages ──────────────────────────────────────────────
app.get('/api/conversations/:id/messages', async (req, res) => {
  const r = await front('GET', `/conversations/${req.params.id}/messages`);
  res.status(r.status).json(r.data);
});

// ─── Cleaned preview for reading a thread inline ─────────────────────────────
app.get('/api/conversations/:id/preview', async (req, res) => {
  const r = await front('GET', `/conversations/${req.params.id}/messages?limit=10`);
  if (!r.ok) return res.status(r.status).json(r.data);
  const msgs = (r.data._results || []).map(m => ({
    from: m.author?.email || m.recipients?.find(x => x.role === 'from')?.handle || 'unknown',
    inbound: m.is_inbound !== false,
    date: m.created_at,
    text: (m.text || (m.body || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 6000),
  }));
  // Front returns newest-first; show chronological
  res.json({ messages: msgs.reverse() });
});

// ─── Tags ("folders") ────────────────────────────────────────────────────────
const tagCache = {}; // lowercased name -> tag id
async function ensureTag(name) {
  const key = name.toLowerCase();
  if (tagCache[key]) return tagCache[key];
  const list = await front('GET', '/tags');
  if (list.ok) (list.data._results || []).forEach(t => { if (t.name) tagCache[t.name.toLowerCase()] = t.id; });
  if (tagCache[key]) return tagCache[key];
  const created = await front('POST', '/tags', { name });
  if (created.ok && created.data.id) { tagCache[key] = created.data.id; return created.data.id; }
  return null;
}

app.get('/api/tags', async (req, res) => {
  const r = await front('GET', '/tags');
  res.status(r.ok ? 200 : r.status).json(r.data);
});

// Move a conversation to a "folder" = apply a tag (does NOT archive)
app.post('/api/conversations/:id/move', async (req, res) => {
  const folder = ((req.body || {}).folder || 'Respond').trim();
  const tagId = await ensureTag(folder);
  if (!tagId) return res.status(500).json({ error: `Couldn't find or create the "${folder}" tag in Front. Create it manually in Front, then try again.` });
  const r = await front('POST', `/conversations/${req.params.id}/tags`, { tag_ids: [tagId] });
  if (!r.ok) return res.status(r.status).json({ error: 'Failed to tag conversation', details: r.data });
  res.json({ ok: true, folder });
});

// Remove a conversation from a "folder" = remove the tag
app.post('/api/conversations/:id/unmove', async (req, res) => {
  const folder = ((req.body || {}).folder || 'Respond').trim();
  const tagId = await ensureTag(folder);
  if (!tagId) return res.json({ ok: true }); // nothing to remove
  await front('DELETE', `/conversations/${req.params.id}/tags`, { tag_ids: [tagId] });
  res.json({ ok: true });
});

// ─── Claude draft reply → saves to Front as editable draft ──────────────────
app.post('/api/conversations/:id/draft-reply', async (req, res) => {
  if (!anthropic) return res.status(400).json({ error: 'ANTHROPIC_API_KEY not set in .env' });

  const convoId = req.params.id;
  const { tone = 'professional', customInstructions = '', saveToFront = false } = req.body || {};

  try {
    // 1. Fetch the conversation messages for Claude context
    const msgsResp = await front('GET', `/conversations/${convoId}/messages?limit=20`);
    if (!msgsResp.ok) return res.status(msgsResp.status).json(msgsResp.data);

    const messages = (msgsResp.data._results || []).reverse(); // oldest first
    if (messages.length === 0) return res.status(400).json({ error: 'no messages in conversation' });

    const thread = messages.map(m => {
      const from = m.author?.email || m.author?.username || m.recipients?.find(r => r.role === 'from')?.handle || 'customer';
      const body = (m.text || m.body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 3000);
      return `From: ${from}\nSubject: ${m.subject || ''}\n\n${body}`;
    }).join('\n\n---\n\n');

    // 2. Ask Claude to draft a reply
    const systemPrompt = `You are drafting an email reply on behalf of Micah Lancaster, founder of I'm Possible Training (basketball skills training company). Write replies that are:
- ${tone === 'friendly' ? 'Warm, personable, conversational' : tone === 'brief' ? 'Short and direct — 2-3 sentences max' : 'Professional but friendly'}
- Signed "Micah" at the end
- Specific to what the person actually asked — no generic templates
- Just the body text — no subject line, no "Dear X" header unless the original used one
${customInstructions ? `\nExtra instructions: ${customInstructions}` : ''}`;

    const response = await anthropic.messages.create({
      model: 'claude-opus-4-6',
      max_tokens: 1024,
      system: systemPrompt,
      messages: [{
        role: 'user',
        content: `Here's the email thread. Draft a reply to the most recent message:\n\n${thread}`,
      }],
    });

    const draftText = response.content.find(b => b.type === 'text')?.text || '';
    if (!draftText) return res.status(500).json({ error: 'Claude returned no text' });

    // For the in-app queue we just need the text — skip the Front round-trip.
    if (!saveToFront) return res.json({ success: true, draft: draftText });

    // Otherwise also persist it to Front as a private editable draft.
    const convoResp = await front('GET', `/conversations/${convoId}`);
    if (!convoResp.ok) return res.status(convoResp.status).json(convoResp.data);

    const channelId = convoResp.data.last_message?.channel_id || messages[messages.length - 1]?.channel_id;
    if (!channelId) return res.status(500).json({ error: 'No channel ID on conversation', preview: draftText });

    const draftResp = await front('POST', `/conversations/${convoId}/drafts`, {
      channel_id: channelId,
      body: draftText,
      mode: 'private',
    });

    if (!draftResp.ok) {
      console.error('Draft save failed:', draftResp.status, draftResp.data);
      return res.status(draftResp.status).json({ error: 'Failed to save draft to Front', details: draftResp.data, preview: draftText });
    }

    res.json({ success: true, draft: draftText, frontDraftId: draftResp.data.id });
  } catch (err) {
    console.error('Draft error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── Send a reply (the edited/approved draft) ────────────────────────────────
app.post('/api/conversations/:id/send', async (req, res) => {
  const convoId = req.params.id;
  const { body, archive = true } = req.body || {};
  if (!body || !body.trim()) return res.status(400).json({ error: 'body required' });

  // Need the channel to send from
  const convoResp = await front('GET', `/conversations/${convoId}`);
  if (!convoResp.ok) return res.status(convoResp.status).json(convoResp.data);
  const channelId = convoResp.data.last_message?.channel_id;
  if (!channelId) return res.status(500).json({ error: 'No channel ID on conversation' });

  // Reply in-thread: Front infers recipients from the conversation
  const r = await front('POST', `/conversations/${convoId}/messages`, {
    channel_id: channelId,
    body,
    options: { archive },
  });
  if (!r.ok) return res.status(r.status).json({ error: 'Send failed', details: r.data });
  res.json({ ok: true });
});

app.patch('/api/conversations/:id/archive', async (req, res) => {
  const r = await front('PATCH', `/conversations/${req.params.id}`, { status: 'archived' });
  res.status(r.status).json(r.data);
});

app.listen(PORT, () => {
  console.log(`\nFront Inbox Manager → http://localhost:${PORT}`);
  console.log(`Token: ${FRONT_TOKEN.slice(0, 8)}…\n`);
});
