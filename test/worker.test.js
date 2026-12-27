import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import worker, { Shots } from '../worker/worker.js';

// --- helpers ---

function makeEnv(overrides = {}) {
  return { GITHUB_TOKEN: 'ghp_test', GITHUB_REPO: 'owner/repo', ALLOWED_ORIGINS: '*', ...overrides };
}

function makeRequest(method, path, body, headers = {}) {
  const url = `https://proxy.example.com${path}`;
  const init = { method, headers: { 'Content-Type': 'application/json', Origin: 'https://mysite.com', ...headers } };
  if (body !== undefined) init.body = JSON.stringify(body);
  return new Request(url, init);
}

function validBody(overrides = {}) {
  return { title: 'Test bug', type: 'bug', ...overrides };
}

let originalFetch;

function mockGitHub(status, body) {
  globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// --- tests ---

describe('gh-feedback worker', () => {
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  // Success path
  it('returns 201 with issueNumber and issueUrl on valid POST', async () => {
    mockGitHub(201, { number: 42, html_url: 'https://github.com/owner/repo/issues/42' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 201);
    const data = await res.json();
    assert.strictEqual(data.issueNumber, 42);
    assert.strictEqual(data.issueUrl, 'https://github.com/owner/repo/issues/42');
  });

  // Validation
  it('returns 400 when title is missing', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', { type: 'bug' }), makeEnv());
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /title/i);
  });

  it('returns 400 when title exceeds 120 chars', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x'.repeat(121) }), makeEnv());
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /120/);
  });

  it('returns 400 when description exceeds 2000 chars', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'ok', description: 'x'.repeat(2001) }), makeEnv());
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /2000/);
  });

  it('defaults type to bug when not provided', async () => {
    let sentBody;
    globalThis.fetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ number: 1, html_url: 'https://github.com/o/r/issues/1' }), { status: 201 });
    };
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'No type' }), makeEnv());
    assert.ok(sentBody.labels.includes('bug'));
    assert.match(sentBody.body, /Bug/);
  });

  // Env checks
  it('returns 500 when GITHUB_TOKEN is missing', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ GITHUB_TOKEN: '' }));
    assert.strictEqual(res.status, 500);
    const data = await res.json();
    assert.match(data.error, /misconfigured/i);
  });

  it('returns 500 when GITHUB_REPO is missing', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ GITHUB_REPO: '' }));
    assert.strictEqual(res.status, 500);
    const data = await res.json();
    assert.match(data.error, /misconfigured/i);
  });

  // CORS
  it('returns 403 when origin is not in ALLOWED_ORIGINS', async () => {
    const env = makeEnv({ ALLOWED_ORIGINS: 'https://allowed.com' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), env);
    assert.strictEqual(res.status, 403);
  });

  it('allows request when origin matches ALLOWED_ORIGINS', async () => {
    mockGitHub(201, { number: 1, html_url: 'https://github.com/o/r/issues/1' });
    const env = makeEnv({ ALLOWED_ORIGINS: 'https://other.com, https://mysite.com' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), env);
    assert.strictEqual(res.status, 201);
  });

  it('allows any origin when ALLOWED_ORIGINS is *', async () => {
    mockGitHub(201, { number: 1, html_url: 'https://github.com/o/r/issues/1' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 201);
  });

  // Routing
  it('returns 405 for GET requests', async () => {
    const res = await worker.fetch(makeRequest('GET', '/feedback'), makeEnv());
    assert.strictEqual(res.status, 405);
  });

  it('returns 404 for POST to unknown path', async () => {
    const res = await worker.fetch(makeRequest('POST', '/other', validBody()), makeEnv());
    assert.strictEqual(res.status, 404);
  });

  it('handles POST to / same as POST to /feedback', async () => {
    mockGitHub(201, { number: 7, html_url: 'https://github.com/o/r/issues/7' });
    const res = await worker.fetch(makeRequest('POST', '/', validBody()), makeEnv());
    assert.strictEqual(res.status, 201);
    const data = await res.json();
    assert.strictEqual(data.issueNumber, 7);
  });

  it('returns 204 with CORS headers for OPTIONS', async () => {
    const req = makeRequest('OPTIONS', '/feedback');
    const res = await worker.fetch(req, makeEnv());
    assert.strictEqual(res.status, 204);
    assert.ok(res.headers.get('Access-Control-Allow-Origin'));
    assert.ok(res.headers.get('Access-Control-Allow-Methods'));
  });

  // GitHub error mapping
  it('maps GitHub 401 to 401 with error message', async () => {
    mockGitHub(401, { message: 'Bad credentials' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 401);
    const data = await res.json();
    assert.match(data.error, /token/i);
  });

  it('maps GitHub 403 to 403 with error message', async () => {
    mockGitHub(403, { message: 'Forbidden' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 403);
    const data = await res.json();
    assert.match(data.error, /rate limit|permission/i);
  });

  it('maps GitHub 404 to 404 with error message', async () => {
    mockGitHub(404, { message: 'Not Found' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 404);
    const data = await res.json();
    assert.match(data.error, /repository/i);
  });

  it('maps GitHub 422 to 422 with error message', async () => {
    mockGitHub(422, { message: 'Validation Failed' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 422);
    const data = await res.json();
    assert.match(data.error, /rejected/i);
  });

  it('returns 502 on network error', async () => {
    globalThis.fetch = async () => { throw new Error('Network fail'); };
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 502);
    const data = await res.json();
    assert.match(data.error, /reach github/i);
  });

  // Label merging
  it('merges client labels with type-derived labels', async () => {
    let sentBody;
    globalThis.fetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ number: 1, html_url: 'https://github.com/o/r/issues/1' }), { status: 201 });
    };
    await worker.fetch(makeRequest('POST', '/feedback', validBody({ type: 'feature', labels: ['enhancement', 'ui', 'priority'] })), makeEnv());
    // 'enhancement' is type-derived for feature; should not be duplicated
    assert.deepStrictEqual(sentBody.labels, ['enhancement', 'ui', 'priority']);
  });

  // CORS on all responses
  it('includes CORS headers on all responses', async () => {
    // Check error response has CORS headers
    const res = await worker.fetch(makeRequest('GET', '/feedback'), makeEnv());
    assert.ok(res.headers.get('Access-Control-Allow-Origin'));

    // Check success response has CORS headers
    mockGitHub(201, { number: 1, html_url: 'https://github.com/o/r/issues/1' });
    const res2 = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.ok(res2.headers.get('Access-Control-Allow-Origin'));
  });

  // Repo URL normalization
  it('normalizes full GitHub URL in GITHUB_REPO to owner/repo', async () => {
    let fetchedUrl;
    globalThis.fetch = async (url, opts) => {
      fetchedUrl = url;
      return new Response(JSON.stringify({ number: 10, html_url: 'https://github.com/test/repo/issues/10' }), { status: 201 });
    };
    await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ GITHUB_REPO: 'https://github.com/test/repo' }));
    assert.strictEqual(fetchedUrl, 'https://api.github.com/repos/test/repo/issues');
  });

  it('normalizes www GitHub URL with trailing slash in GITHUB_REPO', async () => {
    let fetchedUrl;
    globalThis.fetch = async (url, opts) => {
      fetchedUrl = url;
      return new Response(JSON.stringify({ number: 11, html_url: 'https://github.com/test/repo/issues/11' }), { status: 201 });
    };
    await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ GITHUB_REPO: 'https://www.github.com/test/repo/' }));
    assert.strictEqual(fetchedUrl, 'https://api.github.com/repos/test/repo/issues');
  });

  // Invalid JSON body
  it('returns 400 with Invalid JSON for non-JSON body', async () => {
    const url = 'https://proxy.example.com/feedback';
    const req = new Request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://mysite.com' },
      body: 'not json',
    });
    const res = await worker.fetch(req, makeEnv());
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /Invalid JSON/i);
  });

  // Invalid type
  it('returns 400 for invalid feedback type', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', type: 'invalid' }), makeEnv());
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /invalid type/i);
  });

  // Unmapped GitHub status (e.g. 429 rate limit)
  it('returns 502 with GitHub API error for unmapped status codes', async () => {
    mockGitHub(429, { message: 'Rate limit exceeded' });
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.strictEqual(res.status, 502);
    const data = await res.json();
    assert.match(data.error, /GitHub API error/i);
  });

  // Severity in issue body
  it('includes severity in GitHub issue body when provided', async () => {
    let sentBody;
    globalThis.fetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ number: 20, html_url: 'https://github.com/o/r/issues/20' }), { status: 201 });
    };
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', type: 'bug', severity: 'high' }), makeEnv());
    assert.match(sentBody.body, /\*\*Severity:\*\* high/);
  });

  // Context in issue body
  it('includes context details block in GitHub issue body when provided', async () => {
    let sentBody;
    globalThis.fetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ number: 21, html_url: 'https://github.com/o/r/issues/21' }), { status: 201 });
    };
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', type: 'bug', context: { page: 'test', version: '1.0' } }), makeEnv());
    assert.match(sentBody.body, /<details>/);
    assert.match(sentBody.body, /page/);
    assert.match(sentBody.body, /version/);
  });

  // Whitespace-only title
  it('returns 400 when title is whitespace-only', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: '   ', type: 'bug' }), makeEnv());
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /title/i);
  });

  // Labels capped at 10
  it('caps labels at 10 in GitHub API request', async () => {
    let sentBody;
    globalThis.fetch = async (_url, opts) => {
      sentBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ number: 50, html_url: 'https://github.com/o/r/issues/50' }), { status: 201 });
    };
    const manyLabels = Array.from({ length: 15 }, (_, i) => `label-${i}`);
    await worker.fetch(makeRequest('POST', '/feedback', validBody({ labels: manyLabels })), makeEnv());
    // type-derived 'bug' + 15 custom = 16 total before cap; should be sliced to 10
    assert.ok(sentBody.labels.length <= 10, `Expected at most 10 labels, got ${sentBody.labels.length}`);
  });

  // Worker accepts ui/docs/performance types
  it('accepts ui, docs, and performance as valid types', async () => {
    for (const type of ['ui', 'docs', 'performance']) {
      mockGitHub(201, { number: 30, html_url: 'https://github.com/o/r/issues/30' });
      const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', type }), makeEnv());
      assert.notStrictEqual(res.status, 400, `type "${type}" should not return 400`);
    }
  });
  // Sweep fixes
  function captureGitHub() {
    const box = {};
    globalThis.fetch = async (_url, opts) => {
      box.sent = JSON.parse(opts.body);
      return new Response(JSON.stringify({ number: 1, html_url: 'https://github.com/o/r/issues/1' }), { status: 201 });
    };
    return box;
  }

  it('rejects inherited property names as type', async () => {
    for (const type of ['constructor', 'toString', '__proto__']) {
      const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', type }), makeEnv());
      assert.strictEqual(res.status, 400, `type "${type}"`);
    }
  });

  it('rejects a non-string description', async () => {
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', description: ['x'.repeat(5000)] }), makeEnv());
    assert.strictEqual(res.status, 400);
  });

  it('clips a long context instead of refusing the report', async () => {
    const box = captureGitHub();
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', context: { a: 'v'.repeat(20000), b: 'kept' } }), makeEnv());
    assert.strictEqual(res.status, 201);
    assert.ok(box.sent.body.includes('v'.repeat(1499) + '…'), 'value clipped to 1500');
    assert.ok(!box.sent.body.includes('v'.repeat(1501)));
    assert.ok(box.sent.body.includes('| b | kept |'), 'other rows kept');
  });

  it('drops the last rows when there are too many', async () => {
    const box = captureGitHub();
    const context = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, 'w'.repeat(400)]));
    const res = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', context }), makeEnv());
    assert.strictEqual(res.status, 201);
    assert.ok(box.sent.body.includes('| k0 |'));
    assert.ok(!box.sent.body.includes('| k39 |'), 'rows beyond the size are dropped');
  });

  it('keeps at most 40 rows, clips keys to 60, and never splits an emoji', async () => {
    const box = captureGitHub();
    const context = Object.fromEntries(Array.from({ length: 45 }, (_, i) => [`k${i}`, 'v']));
    context['K'.repeat(80)] = 'long key';
    context.emoji = 'e'.repeat(1498) + '😀tail';
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', context }), makeEnv());
    const b = box.sent.body;
    assert.ok(b.includes('| k39 |') && !b.includes('| k40 |'), '40 rows');
    assert.ok(!b.includes('K'.repeat(60)), 'the key beyond 40 rows is gone too');
    const box2 = captureGitHub();
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', context: { ['K'.repeat(80)]: 'long key', emoji: 'e'.repeat(1498) + '😀tail' } }), makeEnv());
    const b2 = box2.sent.body;
    assert.ok(b2.includes('K'.repeat(59) + '…') && !b2.includes('K'.repeat(60)), 'key clipped to 60');
    assert.ok(b2.includes('e'.repeat(1498) + '…'), 'cut before the emoji, not through it');
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(b2), 'no lone half of a character');
  });

  it('refuses a request over 32 KB before reading it as JSON', async () => {
    const big = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', description: 'd', pad: 'p'.repeat(40000) }), makeEnv());
    assert.strictEqual(big.status, 413);
    const claimed = await worker.fetch(makeRequest('POST', '/feedback', validBody(), { 'Content-Length': '999999' }), makeEnv());
    assert.strictEqual(claimed.status, 413);
  });

  it('limits reports per address with the optional REPORTS binding', async () => {
    captureGitHub();
    const keys = [];
    let left = 1;
    const REPORTS = { limit: async ({ key }) => { keys.push(key); return { success: left-- > 0 }; } };
    const headers = { 'CF-Connecting-IP': '203.0.113.7' };
    const first = await worker.fetch(makeRequest('POST', '/feedback', validBody(), headers), makeEnv({ REPORTS }));
    assert.strictEqual(first.status, 201);
    const second = await worker.fetch(makeRequest('POST', '/feedback', validBody(), headers), makeEnv({ REPORTS }));
    assert.strictEqual(second.status, 429);
    assert.match((await second.json()).error, /Too many reports/);
    assert.deepStrictEqual(keys, ['203.0.113.7', '203.0.113.7']);
    // A limiter that throws never blocks a report.
    const broken = { limit: async () => { throw new Error('down'); } };
    const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ REPORTS: broken }));
    assert.strictEqual(res.status, 201);
  });

  it('says which site sent it, only when origins are named', async () => {
    const named = captureGitHub();
    await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ ALLOWED_ORIGINS: 'https://mysite.com' }));
    assert.match(named.sent.body, /\*Filed from https:\/\/mysite\.com via \[gh-feedback\]/);
    const any = captureGitHub();
    await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv());
    assert.match(any.sent.body, /\*Filed via \[gh-feedback\]/);
  });

  it('allows only low, medium, high and critical as severity', async () => {
    const bad = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', severity: 'x\n\n# injected' }), makeEnv());
    assert.strictEqual(bad.status, 400);
    captureGitHub();
    const ok = await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', severity: 'critical' }), makeEnv());
    assert.strictEqual(ok.status, 201);
  });

  it('drops over-long client labels', async () => {
    const box = captureGitHub();
    await worker.fetch(makeRequest('POST', '/feedback', validBody({ labels: ['ok', 'a'.repeat(300)] })), makeEnv());
    assert.deepStrictEqual(box.sent.labels, ['bug', 'ok']);
  });

  it('a null or non-object body gets a 400 with CORS headers', async () => {
    for (const raw of ['null', '42', '"str"', '[]']) {
      const req = new Request('https://proxy.example.com/feedback', { method: 'POST', headers: { Origin: 'https://mysite.com' }, body: raw });
      const res = await worker.fetch(req, makeEnv());
      assert.strictEqual(res.status, 400, raw);
      assert.ok(res.headers.get('Access-Control-Allow-Origin'), raw);
    }
  });

  it('sends Vary: Origin', async () => {
    const res = await worker.fetch(makeRequest('OPTIONS', '/feedback'), makeEnv({ ALLOWED_ORIGINS: 'https://mysite.com' }));
    assert.match(res.headers.get('Vary') || '', /Origin/);
  });

  it('escapes context values for the table and neutralises mentions', async () => {
    const box = captureGitHub();
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', description: 'hi @octocat',
      context: { name: 'x\n\n</details>\n\n# Pwned @octocat', path: 'a\\|b' } }), makeEnv());
    const b = box.sent.body;
    assert.ok(!b.includes('</details>\n\n# Pwned'), 'newline breakout');
    assert.ok(b.includes('&lt;/details&gt;'), 'angle brackets escaped');
    assert.ok(b.includes('a\\\\\\|b'), 'backslash and pipe escaped');
    assert.ok(!/@octocat/.test(b), 'mentions neutralised');
    assert.ok(b.includes('hi @​octocat'), 'description mention neutralised');
    const box2 = captureGitHub();
    await worker.fetch(makeRequest('POST', '/feedback', { title: 'x', description: 'me@example.com fn@file.js' }), makeEnv());
    assert.ok(box2.sent.body.includes('me@example.com fn@file.js'), 'emails and stack frames intact');
  });

  // Screenshots (the optional SHOTS Durable Object binding)
  function shotsBinding({ failPut = false } = {}) {
    const objects = new Map();
    return {
      objects,
      idFromName: (name) => name,
      get(id) {
        if (!objects.has(id)) {
          const data = new Map();
          objects.set(id, { data, obj: new Shots({ storage: { put: async (k, v) => { data.set(k, v); }, get: async (k) => data.get(k) } }) });
        }
        const o = objects.get(id);
        return { fetch: async (url, init) => {
          if (failPut && init?.method === 'PUT') throw new Error('storage down');
          return o.obj.fetch(new Request(url, init));
        } };
      },
    };
  }
  const JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, 0x4A, 0x46, 0x49, 0x46, 0, 1, 2, 3, 0xFF, 0xD9]);
  // A report with a screenshot: a form, the JSON as "report", the picture as a file.
  async function formRequest(report, bytes, type = 'image/jpeg', headers = {}) {
    const form = new FormData();
    form.append('report', JSON.stringify(report));
    if (bytes) form.append('screenshot', new Blob([bytes], { type }), 'screenshot.jpg');
    const probe = new Request('https://x', { method: 'POST', body: form });
    const body = Buffer.from(await probe.arrayBuffer());
    return new Request('https://proxy.example.com/feedback', { method: 'POST', body,
      headers: { 'Content-Type': probe.headers.get('Content-Type'), 'Content-Length': String(body.length), Origin: 'https://mysite.com', ...headers } });
  }

  it('keeps a screenshot, shows it in the issue, and serves it as a picture only', async () => {
    const box = captureGitHub();
    const SHOTS = shotsBinding();
    const res = await worker.fetch(await formRequest(validBody(), JPEG), makeEnv({ SHOTS }));
    assert.strictEqual(res.status, 201);
    const m = /!\[Screenshot\]\(https:\/\/proxy\.example\.com\/shot\/([0-9a-f-]{36})\.jpg\)/.exec(box.sent.body);
    assert.ok(m, 'image in the issue');
    assert.ok(box.sent.body.indexOf('![Screenshot]') < box.sent.body.indexOf('Filed'), 'before the footer');
    const got = await worker.fetch(new Request(`https://proxy.example.com/shot/${m[1]}.jpg`), makeEnv({ SHOTS }));
    assert.strictEqual(got.status, 200);
    assert.strictEqual(got.headers.get('Content-Type'), 'image/jpeg');
    assert.strictEqual(got.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.strictEqual(got.headers.get('Content-Security-Policy'), "default-src 'none'");
    assert.deepStrictEqual(Buffer.from(await got.arrayBuffer()), JPEG);
    const missing = await worker.fetch(new Request('https://proxy.example.com/shot/00000000-0000-4000-8000-000000000000.jpg'), makeEnv({ SHOTS }));
    assert.strictEqual(missing.status, 404);
    assert.strictEqual((await worker.fetch(new Request('https://proxy.example.com/shot/x.jpg'), makeEnv({ SHOTS }))).status, 405);
  });

  it('serves a picture by what its bytes are, never by what it claims', async () => {
    const box = captureGitHub();
    const SHOTS = shotsBinding();
    const res = await worker.fetch(await formRequest(validBody(), JPEG, 'text/html'), makeEnv({ SHOTS }));
    assert.strictEqual(res.status, 201);
    const id = /shot\/([0-9a-f-]{36})\.jpg/.exec(box.sent.body)[1];
    const got = await worker.fetch(new Request(`https://proxy.example.com/shot/${id}.jpg`), makeEnv({ SHOTS }));
    assert.strictEqual(got.headers.get('Content-Type'), 'image/jpeg');
  });

  it('refuses a screenshot that isn\'t really a picture, or is too big', async () => {
    captureGitHub();
    const SHOTS = shotsBinding();
    const send = async (bytes, type) => worker.fetch(await formRequest(validBody(), bytes, type), makeEnv({ SHOTS }));
    assert.strictEqual((await send(Buffer.from('<h1>hi</h1>'), 'image/jpeg')).status, 400);
    assert.strictEqual((await send(Buffer.from('<svg onload=alert(1)>'), 'image/svg+xml')).status, 400);
    assert.strictEqual((await send(Buffer.concat([JPEG, Buffer.alloc(1_000_001)]))).status, 413);
    assert.strictEqual(SHOTS.objects.size, 0, 'nothing kept');
    // The report itself still has its own 32 KB limit.
    const big = await worker.fetch(await formRequest(validBody({ pad: 'p'.repeat(40000) }), JPEG), makeEnv({ SHOTS }));
    assert.strictEqual(big.status, 413);
    // A body with no length that runs on is cut off at the limit, not read whole.
    let pulled = 0;
    const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(65536)); } });
    const flood = new Request('https://proxy.example.com/feedback', { method: 'POST', body: endless, duplex: 'half',
      headers: { 'Content-Type': 'application/json', Origin: 'https://mysite.com' } });
    assert.strictEqual((await worker.fetch(flood, makeEnv({ SHOTS }))).status, 413);
    assert.ok(pulled < 10, `stopped early (${pulled} chunks)`);
    // A form with no length still works when it's within the limit.
    const req = await formRequest(validBody(), JPEG);
    const noLength = new Request(req.url, { method: 'POST', body: await req.arrayBuffer(), headers: { 'Content-Type': req.headers.get('Content-Type'), Origin: 'https://mysite.com' } });
    assert.strictEqual((await worker.fetch(noLength, makeEnv({ SHOTS }))).status, 201);
  });

  it('without SHOTS a screenshot is left out and the report still goes', async () => {
    const box = captureGitHub();
    const big = Buffer.concat([JPEG, Buffer.alloc(500_000)]);
    const res = await worker.fetch(await formRequest(validBody(), big), makeEnv());
    assert.strictEqual(res.status, 201);
    assert.ok(!box.sent.body.includes('Screenshot'));
    const none = await worker.fetch(new Request('https://proxy.example.com/shot/00000000-0000-4000-8000-000000000000.jpg'), makeEnv());
    assert.strictEqual(none.status, 404);
  });

  it('files the report without the picture when storage fails', async () => {
    const box = captureGitHub();
    const res = await worker.fetch(await formRequest(validBody(), JPEG), makeEnv({ SHOTS: shotsBinding({ failPut: true }) }));
    assert.strictEqual(res.status, 201);
    assert.ok(!box.sent.body.includes('![Screenshot]'));
  });

  // One worker for several repos (ALLOWED_REPOS)
  it('with ALLOWED_REPOS, files in the repo the report names, only if listed', async () => {
    const env = makeEnv({ GITHUB_REPO: undefined, ALLOWED_REPOS: 'zeveck/frog, Other-Org/Pigeon' });
    let url;
    globalThis.fetch = async (u) => { url = u; return new Response(JSON.stringify({ number: 3, html_url: 'https://github.com/zeveck/frog/issues/3' }), { status: 201 }); };
    const ok = await worker.fetch(makeRequest('POST', '/feedback', validBody({ repo: 'zeveck/frog' })), env);
    assert.strictEqual(ok.status, 201);
    assert.strictEqual(url, 'https://api.github.com/repos/zeveck/frog/issues');
    assert.strictEqual((await worker.fetch(makeRequest('POST', '/feedback', validBody({ repo: 'https://github.com/other-org/pigeon/' })), env)).status, 201, 'any case, a URL form');
    for (const repo of ['zeveck/gamegen', 'zeveck-evil/frog', 'zeveck/frog2', 'zeveck', 'zeveck/frog/issues', 'zeveck/..', '', 'zeveck/a b', undefined, 42]) {
      const res = await worker.fetch(makeRequest('POST', '/feedback', validBody({ repo })), env);
      assert.strictEqual(res.status, 403, String(repo));
    }
    // GITHUB_REPO alone still files only there, whatever the report says.
    await worker.fetch(makeRequest('POST', '/feedback', validBody({ repo: 'someone/else' })), makeEnv({ GITHUB_REPO: 'owner/repo' }));
    assert.strictEqual(url, 'https://api.github.com/repos/owner/repo/issues');
    // Neither set: misconfigured.
    assert.strictEqual((await worker.fetch(makeRequest('POST', '/feedback', validBody()), makeEnv({ GITHUB_REPO: undefined }))).status, 500);
  });

  // Signing in as a GitHub App
  describe('as a GitHub App', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    function fakeGitHub({ installed = true, isPrivate = false, labelsAtCreate = true } = {}) {
      const calls = [];
      globalThis.fetch = async (url, init = {}) => {
        const u = new URL(url), auth = init.headers?.Authorization || '';
        calls.push({ method: init.method || 'GET', path: u.pathname, auth, body: init.body ? JSON.parse(init.body) : null });
        const j = (status, body) => new Response(JSON.stringify(body), { status });
        if (u.pathname.endsWith('/installation')) {
          // The app's JWT: signed with its key, for its ID, short-lived.
          const [h, c, sig] = auth.replace('Bearer ', '').split('.');
          const ok = createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig, 'base64url'));
          const claims = JSON.parse(Buffer.from(c, 'base64url'));
          if (!ok || claims.iss !== '123' || claims.exp - claims.iat > 660) return j(401, {});
          return installed ? j(200, { id: 77 }) : j(404, {});
        }
        if (u.pathname === '/app/installations/77/access_tokens') return j(201, { token: 'ghs_INSTALL', expires_at: new Date(Date.now() + 3600e3).toISOString(), repositories: [{ private: isPrivate }] });
        if (u.pathname.endsWith('/issues')) {
          const b = JSON.parse(init.body);
          return j(201, { number: 9, html_url: 'https://github.com/zeveck/frog/issues/9', labels: labelsAtCreate ? b.labels.map(name => ({ name })) : [] });
        }
        if (u.pathname.endsWith('/labels')) return j(200, []);
        return j(404, {});
      };
      return calls;
    }
    const appEnv = (extra = {}) => makeEnv({ GITHUB_TOKEN: undefined, GITHUB_APP_ID: '123', GITHUB_APP_KEY: privateKey, ALLOWED_LABELS: 'player-report', ...extra });

    it('signs in with its key, files with a token for that one repo, and reuses it', async () => {
      const calls = fakeGitHub();
      const env = appEnv({ GITHUB_REPO: undefined, ALLOWED_REPOS: 'zeveck/frog-app-1' });
      const res = await worker.fetch(makeRequest('POST', '/feedback', validBody({ repo: 'zeveck/frog-app-1', labels: ['player-report'] })), env);
      assert.strictEqual(res.status, 201);
      assert.deepStrictEqual(await res.json(), { issueNumber: 9, issueUrl: 'https://github.com/zeveck/frog/issues/9' });
      const tokenCall = calls.find(c => c.path.endsWith('/access_tokens'));
      assert.deepStrictEqual(tokenCall.body, { repositories: ['frog-app-1'], permissions: { issues: 'write', metadata: 'read' } });
      const issue = calls.find(c => c.path === '/repos/zeveck/frog-app-1/issues');
      assert.strictEqual(issue.auth, 'Bearer ghs_INSTALL');
      assert.deepStrictEqual(issue.body.labels, ['bug', 'player-report']);
      assert.ok(!calls.some(c => c.path.endsWith('/labels')), 'labels set at creation: nothing more');
      // A second report for the same repo reuses the token.
      const before = calls.length;
      await worker.fetch(makeRequest('POST', '/feedback', validBody({ repo: 'zeveck/frog-app-1' })), env);
      assert.ok(!calls.slice(before).some(c => c.path.endsWith('/installation')), 'token kept');
    });

    it('takes a PKCS#8 key or a base64 one too', async () => {
      const { privateKey: k8, publicKey: pub8 } = generateKeyPairSync('rsa', { modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
      for (const key of [k8, Buffer.from(privateKey).toString('base64')]) {
        let jwt;
        globalThis.fetch = async (url, init = {}) => {
          if (String(url).endsWith('/installation')) { jwt = init.headers.Authorization.replace('Bearer ', ''); return new Response('{}', { status: 404 }); }
          return new Response('{}', { status: 500 });
        };
        const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), appEnv({ GITHUB_APP_KEY: key, GITHUB_REPO: `o/r${Math.random()}`.replace('.', '') }));
        assert.strictEqual(res.status, 404);
        const [h, c, sig] = jwt.split('.');
        const pub = key === k8 ? pub8 : publicKey;
        assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(pub, Buffer.from(sig, 'base64url')));
      }
    });

    it('check: says whether a report could be filed, afresh each time, and files nothing', async () => {
      const ask = async (env) => { const res = await worker.fetch(makeRequest('POST', '/feedback', { check: true, repo: 'zeveck/check-me' }), env); return [res.status, await res.json()]; };
      const env = appEnv({ GITHUB_REPO: undefined, ALLOWED_REPOS: 'zeveck/check-me' });
      let calls = [];
      const github = (over = {}) => {
        const files = fakeGitHub(over), app = globalThis.fetch;
        calls = files;
        globalThis.fetch = async (url, init = {}) => {
          const u = new URL(url), j = (status, body) => { calls.push({ method: init.method || 'GET', path: u.pathname }); return new Response(JSON.stringify(body), { status }); };
          if (u.pathname === '/app') return j(200, { slug: 'my-reports', owner: { login: 'zeveck' } });
          if (u.pathname === '/repos/zeveck/check-me') return j(over.status || 200, { has_issues: true, archived: false, ...over.repo });
          return app(url, init);
        };
      };
      github();
      assert.deepStrictEqual(await ask(env), [200, { ready: true }]);
      github({ installed: false });     // taken off the repo since: the kept token doesn't hide it
      assert.deepStrictEqual(await ask(env), [200, { ready: false, reason: 'not_installed', error: 'The reporting app isn\'t installed on this repository',
        app: 'my-reports', install: 'https://github.com/apps/my-reports/installations/new', owner: 'zeveck' }]);
      for (const [over, reason] of [[{ repo: { has_issues: false } }, 'issues_off'], [{ repo: { archived: true } }, 'archived'], [{ status: 404 }, 'not_found'], [{ status: 500 }, 'github']]) {
        github(over);
        const [status, body] = await ask(env);
        assert.deepStrictEqual([status, body.ready, body.reason], [200, false, reason]);
        assert.ok(!calls.some(c => c.path.endsWith('/issues')), 'filed nothing');
      }
      const at = globalThis.fetch;     // suspended on GitHub, to stop spam say
      globalThis.fetch = async (url, init) => (String(url).endsWith('/installation') ? new Response(JSON.stringify({ id: 77, suspended_at: '2026-01-01T00:00:00Z' })) : at(url, init));
      assert.strictEqual((await ask(env))[1].reason, 'suspended');
      github();
      assert.strictEqual((await ask(appEnv({ GITHUB_REPO: undefined, ALLOWED_REPOS: 'zeveck/other' })))[0], 403);
      assert.deepStrictEqual(await ask(makeEnv({ GITHUB_REPO: 'zeveck/check-me' })), [200, { ready: true }]);   // with GITHUB_TOKEN
    });

    it('says plainly when the app isn\'t installed on the repo', async () => {
      fakeGitHub({ installed: false });
      const res = await worker.fetch(makeRequest('POST', '/feedback', validBody()), appEnv({ GITHUB_REPO: 'zeveck/not-installed' }));
      assert.strictEqual(res.status, 404);
      assert.match((await res.json()).error, /isn't installed on this repository/);
    });

    it('adds labels after, when GitHub dropped them; and a private repo\'s issue isn\'t linked', async () => {
      const calls = fakeGitHub({ labelsAtCreate: false, isPrivate: true });
      const res = await worker.fetch(makeRequest('POST', '/feedback', validBody({ labels: ['player-report'] })), appEnv({ GITHUB_REPO: 'zeveck/secret-game' }));
      assert.strictEqual(res.status, 201);
      assert.strictEqual((await res.json()).private, true);
      const add = calls.find(c => c.path === '/repos/zeveck/secret-game/issues/9/labels');
      assert.deepStrictEqual(add.body, { labels: ['bug', 'player-report'] });
    });

    it('as an app, only the type\'s label and ALLOWED_LABELS, never labels a stranger makes up', async () => {
      const calls = fakeGitHub();
      await worker.fetch(makeRequest('POST', '/feedback', validBody({ labels: ['player-report', 'spam-1', 'spam-2'] })),
        appEnv({ GITHUB_REPO: 'zeveck/label-test', ALLOWED_LABELS: 'player-report' }));
      assert.deepStrictEqual(calls.find(c => c.path.endsWith('/issues')).body.labels, ['bug', 'player-report']);
    });

    it('drops a cached token GitHub refuses, so the next report gets a fresh one', async () => {
      let refuse = true, tokens = 0;
      globalThis.fetch = async (url, init = {}) => {
        const u = new URL(url);
        const j = (status, body) => new Response(JSON.stringify(body), { status });
        if (u.pathname.endsWith('/installation')) return j(200, { id: 77 });
        if (u.pathname.endsWith('/access_tokens')) { tokens++; return j(201, { token: `ghs_${tokens}`, expires_at: new Date(Date.now() + 3600e3).toISOString(), repositories: [{}] }); }
        if (u.pathname.endsWith('/issues')) return refuse ? j(401, {}) : j(201, { number: 1, html_url: 'x', labels: [{ name: 'bug' }] });
        return j(404, {});
      };
      const env = appEnv({ GITHUB_REPO: 'zeveck/reinstalled' });
      assert.strictEqual((await worker.fetch(makeRequest('POST', '/feedback', validBody()), env)).status, 401);
      refuse = false;
      assert.strictEqual((await worker.fetch(makeRequest('POST', '/feedback', validBody()), env)).status, 201);
      assert.strictEqual(tokens, 2, 'a new token after the refusal');
    });
  });
});
