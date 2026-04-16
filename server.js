require('dotenv').config();
const express = require('express');
const path = require('path');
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

// ─── Front API helper ────────────────────────────────────────────────────────
async function front(method, urlOrPath, body = null) {
  const url = urlOrPath.startsWith('http') ? urlOrPath : `${FRONT_BASE}${urlOrPath}`;
  const opts = {
    method,
    headers: { 'Authorization': `Bearer ${FRONT_TOKEN}`, 'Content-Type': 'application/json', 'Accept': 'application/json' },
  };
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(url, opts);
  if (r.status === 204) return { ok: true, status: 200, data: { ok: true } };
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

// ─── Fetch all pages from a Front list endpoint ──────────────────────────────
async function fetchAllPages(firstPath, max = 2000, onProgress) {
  const all = [];
  let nextUrl = firstPath;
  while (nextUrl && all.length < max) {
    const { ok, status, data } = await front('GET', nextUrl);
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

  const result = await fetchAllPages(p, 2000, n => console.log(`  ${n} loaded…`));
  if (!result.ok) return res.status(result.status).json(result.data);
  res.json({ _results: result.results, _total: result.results.length, _hasMore: result.hasMore });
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

  const PARALLEL = 15;
  let archived = 0, failed = 0;

  for (let i = 0; i < ids.length; i += PARALLEL) {
    const batch = ids.slice(i, i + PARALLEL);

    const results = await Promise.allSettled(batch.map(async id => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await front('PATCH', `/conversations/${id}`, { status: 'archived' });
        if (r.ok) return true;
        if (r.status === 429) {
          // Rate limited — back off and retry
          const wait = Math.min(10000, (attempt + 1) * 2000);
          console.warn(`  429 on ${id}, waiting ${wait}ms (attempt ${attempt + 1})`);
          await new Promise(resolve => setTimeout(resolve, wait));
          continue;
        }
        // Other error — don't retry
        console.error(`  Failed ${id}: ${r.status}`);
        return false;
      }
      return false; // exhausted retries
    }));

    results.forEach(r => {
      if (r.status === 'fulfilled' && r.value) archived++;
      else failed++;
    });

    // Send progress
    try {
      res.write(`data: ${JSON.stringify({ archived, failed, total: ids.length })}\n\n`);
    } catch { break; } // client disconnected

    // Small delay between batches to stay under rate limit
    if (i + PARALLEL < ids.length) await new Promise(r => setTimeout(r, 100));
  }

  try {
    res.write(`data: ${JSON.stringify({ done: true, archived, failed, total: ids.length })}\n\n`);
  } catch {}
  res.end();
});

// ─── Get conversation messages ──────────────────────────────────────────────
app.get('/api/conversations/:id/messages', async (req, res) => {
  const r = await front('GET', `/conversations/${req.params.id}/messages`);
  res.status(r.status).json(r.data);
});

// ─── Claude draft reply → saves to Front as editable draft ──────────────────
app.post('/api/conversations/:id/draft-reply', async (req, res) => {
  if (!anthropic) return res.status(400).json({ error: 'ANTHROPIC_API_KEY not set in .env' });

  const convoId = req.params.id;
  const { tone = 'professional', customInstructions = '' } = req.body || {};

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

    // 3. Get the channel ID from the conversation
    const convoResp = await front('GET', `/conversations/${convoId}`);
    if (!convoResp.ok) return res.status(convoResp.status).json(convoResp.data);

    const channelId = convoResp.data.last_message?.channel_id || messages[messages.length - 1]?.channel_id;
    if (!channelId) return res.status(500).json({ error: 'No channel ID on conversation', preview: draftText });

    // 4. Save the draft to Front — creates a private draft attached to the conversation
    const draftResp = await front('POST', `/conversations/${convoId}/drafts`, {
      channel_id: channelId,
      body: draftText,
      mode: 'private', // 'shared' if you want teammates to see it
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

app.patch('/api/conversations/:id/archive', async (req, res) => {
  const r = await front('PATCH', `/conversations/${req.params.id}`, { status: 'archived' });
  res.status(r.status).json(r.data);
});

app.listen(PORT, () => {
  console.log(`\nFront Inbox Manager → http://localhost:${PORT}`);
  console.log(`Token: ${FRONT_TOKEN.slice(0, 8)}…\n`);
});
