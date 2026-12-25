// gh-feedback proxy worker
// Setup:
//   1. Edit wrangler.toml: set GITHUB_REPO to your "owner/repo"
//   2. Set ALLOWED_ORIGINS to your site's origin (not "*" in production!)
//   3. npx wrangler secret put GITHUB_TOKEN
//   4. npx wrangler deploy
// Optional: a REPORTS rate-limit binding (see wrangler.toml) caps reports per address.

const TYPE_LABELS = { bug: 'bug', feature: 'enhancement', question: 'question', ui: 'ui', docs: 'documentation', performance: 'performance' };
const TYPE_DISPLAY = { bug: 'Bug', feature: 'Feature Request', question: 'Question', ui: 'UI', docs: 'Documentation', performance: 'Performance' };
const SEVERITIES = ['low', 'medium', 'high', 'critical'];
const MAX_LABEL_LENGTH = 50;      // GitHub's own limit on a label name
const MAX_CONTEXT_BYTES = 8000;   // JSON size of the context object, once clipped
const MAX_CONTEXT_VALUE = 1500;   // characters in one context value
const MAX_CONTEXT_ROWS = 40;
const MAX_BODY_BYTES = 32768;     // the whole request

/** Clip a context object to fit: each value, then the last rows if still too big. */
function fitContext(ctx) {
  // Never cut a character in two (an emoji is two UTF-16 units).
  const clip = (s, n) => {
    if (s.length <= n) return s;
    let end = n - 1;
    if (/[\uD800-\uDBFF]/.test(s[end - 1])) end--;
    return s.slice(0, end) + '…';
  };
  const text = (v) => {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v) ?? String(v); } catch { return String(v); } // circular, BigInt
  };
  const rows = Object.entries(ctx).slice(0, MAX_CONTEXT_ROWS)
    .map(([k, v]) => [clip(String(k), 60), clip(text(v), MAX_CONTEXT_VALUE)]);
  while (rows.length && JSON.stringify(Object.fromEntries(rows)).length > MAX_CONTEXT_BYTES) rows.pop();
  return rows;
}

/** Stop "@name" from pinging a GitHub user (a zero-width space after the @). */
function noMentions(s) {
  return String(s).replace(/(^|[^\w])@(?=\w)/g, '$1@\u200B');
}

/** Make a value safe inside one cell of a Markdown table. */
function escCell(s) {
  return noMentions(String(s)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([|`*_~])/g, '\\$1'));
}

function corsHeaders(origin, env) {
  const ao = env.ALLOWED_ORIGINS || '*';
  const allowedOrigin = ao === '*' ? '*' : (originAllowed(origin, env) ? origin : 'null');
  return { 'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
}

function originAllowed(origin, env) {
  const ao = env.ALLOWED_ORIGINS || '*';
  return ao === '*' || ao.split(',').map(s => s.trim()).includes(origin);
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '*';
    const cors = corsHeaders(origin, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, cors);
    if (url.pathname !== '/' && url.pathname !== '/feedback') return json({ error: 'Not found' }, 404, cors);
    if (!originAllowed(origin, env)) return json({ error: 'Origin not allowed' }, 403, cors);
    if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) return json({ error: 'Server misconfigured' }, 500, cors);
    if (env.REPORTS) {
      const key = request.headers.get('CF-Connecting-IP') || 'unknown';
      let ok = true;
      try { ({ success: ok } = await env.REPORTS.limit({ key })); } catch { /* a broken limiter never blocks reports */ }
      if (!ok) return json({ error: 'Too many reports from here just now. Try again in a minute.' }, 429, cors);
    }

    // Normalize GITHUB_REPO — accept full URL or owner/repo
    const repo = env.GITHUB_REPO.replace(/^https?:\/\/(www\.)?github\.com\//, '').replace(/\/$/, '');

    const tooBig = () => json({ error: 'Report too large' }, 413, cors);
    if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return tooBig();
    let text;
    try { text = await request.text(); } catch { return json({ error: 'Invalid JSON' }, 400, cors); }
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return tooBig();
    let body;
    try { body = JSON.parse(text); } catch { return json({ error: 'Invalid JSON' }, 400, cors); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Body must be a JSON object' }, 400, cors);

    if (!body.title || typeof body.title !== 'string' || !body.title.trim().length) return json({ error: 'Title is required' }, 400, cors);
    if (body.title.length > 120) return json({ error: 'Title must be 120 characters or fewer' }, 400, cors);
    const type = body.type || 'bug';
    if (typeof type !== 'string' || !Object.hasOwn(TYPE_LABELS, type)) return json({ error: 'Invalid type — must be bug, feature, question, ui, docs, or performance' }, 400, cors);
    if (body.description != null && typeof body.description !== 'string')
      return json({ error: 'Description must be a string' }, 400, cors);
    if (body.description && body.description.length > 2000)
      return json({ error: 'Description must be 2000 characters or fewer' }, 400, cors);
    if (body.severity != null && body.severity !== '' && !SEVERITIES.includes(body.severity))
      return json({ error: 'Invalid severity — must be low, medium, high, or critical' }, 400, cors);
    const hasContext = body.context != null && typeof body.context === 'object' && !Array.isArray(body.context);
    const contextRows = hasContext ? fitContext(body.context) : [];

    const desc = body.description ? noMentions(body.description) : 'No description provided.';
    let issueBody = `**Type:** ${TYPE_DISPLAY[type]}\n\n`;
    if (body.severity) issueBody += `**Severity:** ${body.severity}\n\n`;
    issueBody += `${desc}\n\n`;
    if (contextRows.length) {
      issueBody += `<details>\n<summary>Context</summary>\n\n| Key | Value |\n|-----|-------|\n`;
      issueBody += contextRows.map(([k, v]) => `| ${escCell(k)} | ${escCell(v)} |`).join('\n');
      issueBody += `\n\n</details>\n\n`;
    }
    // Which site sent it, when only named sites may (with "*" any page could claim any origin).
    const from = (env.ALLOWED_ORIGINS || '*') !== '*' ? ` from ${escCell(origin)}` : '';
    issueBody += `---\n*Filed${from} via [gh-feedback](https://github.com/zeveck/gh-feedback)*`;

    let labels = [TYPE_LABELS[type]];
    if (Array.isArray(body.labels)) {
      for (const l of body.labels) {
        if (typeof l !== 'string' || !l.trim() || l.length > MAX_LABEL_LENGTH) continue;
        if (!labels.includes(l)) labels.push(l);
      }
    }
    labels = labels.slice(0, 10);

    let ghRes;
    try {
      ghRes = await fetch(`https://api.github.com/repos/${repo}/issues`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${env.GITHUB_TOKEN}`, 'Content-Type': 'application/json',
          'Accept': 'application/vnd.github+json', 'User-Agent': 'gh-feedback-proxy/1.0' },
        body: JSON.stringify({ title: body.title, body: issueBody, labels }),
      });
    } catch { return json({ error: 'Failed to reach GitHub API' }, 502, cors); }

    if (ghRes.status === 201) {
      const data = await ghRes.json();
      return json({ issueNumber: data.number, issueUrl: data.html_url }, 201, cors);
    }

    const errors = { 401: 'GitHub token invalid or expired', 403: 'GitHub rate limit exceeded or insufficient permissions',
      404: 'Repository not found — check GITHUB_REPO', 422: 'GitHub rejected the issue — check labels and repo settings' };
    return json({ error: errors[ghRes.status] || 'GitHub API error' }, errors[ghRes.status] ? ghRes.status : 502, cors);
  },
};
