import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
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

  // Speaking where the browser can't (voice-server): /transcribe with Workers AI
  function fakeAI(reply = { text: ' I fell through the floor. ' }) {
    const calls = [];
    return { calls, run: async (model, input) => {
      calls.push({ model, input, bytes: input.audio?.body ? Buffer.from(await new Response(input.audio.body).arrayBuffer()) : null });
      if (reply instanceof Error) throw reply;
      return reply;
    } };
  }
  const audioReq = (bytes, type = 'audio/webm', query = '?lang=en-GB', headers = {}) =>
    new Request(`https://proxy.example.com/transcribe${query}`, { method: 'POST', body: bytes,
      headers: { 'Content-Type': type, Origin: 'https://mysite.com', ...headers } });

  it('turns a recording into text with Whisper, passing the bytes as they are', async () => {
    const AI = fakeAI();
    const res = await worker.fetch(audioReq(Buffer.from('webm-bytes'), 'audio/webm;codecs=opus'), makeEnv({ AI, ALLOWED_ORIGINS: 'https://mysite.com' }));
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { text: 'I fell through the floor.' });
    assert.strictEqual(AI.calls[0].model, '@cf/openai/whisper-large-v3-turbo');
    assert.strictEqual(AI.calls[0].input.audio.contentType, 'audio/webm');
    assert.strictEqual(AI.calls[0].input.language, 'en');
    assert.deepStrictEqual(AI.calls[0].bytes, Buffer.from('webm-bytes'));
    assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'https://mysite.com');
  });

  it('transcribe: only with AI, only from allowed sites, only audio, only so long, and limited', async () => {
    const env = makeEnv({ AI: fakeAI(), ALLOWED_ORIGINS: 'https://mysite.com' });
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('x')), makeEnv())).status, 404);
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('x'), 'audio/webm', '', { Origin: 'https://evil.example' }), env)).status, 403);
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('x'), 'text/html'), env)).status, 415);
    assert.strictEqual((await worker.fetch(audioReq(Buffer.alloc(2_000_001)), env)).status, 413);
    let left = 1;
    const VOICE = { limit: async () => ({ success: left-- > 0 }) };
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('x')), { ...env, VOICE })).status, 200);
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('x')), { ...env, VOICE })).status, 429);
    // Past the daily allowance (or any failure): said plainly.
    const down = await worker.fetch(audioReq(Buffer.from('x')), makeEnv({ AI: fakeAI(new Error('4006: daily free allocation')) }));
    assert.strictEqual(down.status, 503);
    assert.match((await down.json()).error, /type it instead/);
    // A preflight is answered, so a browser may send audio.
    const pre = await worker.fetch(new Request('https://proxy.example.com/transcribe', { method: 'OPTIONS', headers: { Origin: 'https://mysite.com' } }), env);
    assert.strictEqual(pre.status, 204);
    assert.match(pre.headers.get('Access-Control-Allow-Headers'), /Content-Type/);
  });

  it('transcribe: a daily total, kept in SHOTS, stops it for the day', async () => {
    const SHOTS = shotsBinding();
    const env = makeEnv({ AI: fakeAI(), SHOTS, VOICE_PER_DAY: '2', ALLOWED_ORIGINS: 'https://mysite.com' });
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('a')), env)).status, 200);
    assert.strictEqual((await worker.fetch(audioReq(Buffer.from('b')), env)).status, 200);
    const third = await worker.fetch(audioReq(Buffer.from('c')), env);
    assert.strictEqual(third.status, 503);
    assert.match((await third.json()).error, /used a lot today/);
    assert.strictEqual(env.AI.calls.length, 2, 'Whisper not asked past the total');
    assert.ok([...SHOTS.objects.keys()].some((k) => /^voice-\d{4}-\d{2}-\d{2}$/.test(k)), 'one count a day');
    assert.strictEqual((await worker.fetch(audioReq(Buffer.alloc(1_000_001)), env)).status, 413, '1 MB a recording');
  });
});
