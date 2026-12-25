import { test, expect } from '@playwright/test';

// Proxy mode with send-screenshot: the page's picture goes with the report.
const FIXTURE = '/test/fixtures/test-page.html';

async function addForm(page, attrs) {
  await page.evaluate((attrs) => {
    document.body.insertAdjacentHTML('beforeend', `<gh-feedback id="shot" repo="test/repo" endpoint="/feedback" trigger="none" ${attrs}></gh-feedback>`);
    const el = document.getElementById('shot');
    // A big picture, so it has to be made smaller.
    const c = document.createElement('canvas');
    c.width = 3000; c.height = 1500;
    const g = c.getContext('2d');
    for (let i = 0; i < 3000; i += 50) { g.fillStyle = `hsl(${i % 360} 80% 50%)`; g.fillRect(i, 0, 50, 1500); }
    window._shotCalls = 0;
    // What the form hands to fetch, read in the page (WebKit's test tooling can't
    // show a file inside an intercepted request).
    window.__forms = [];
    const realFetch = window.fetch;
    window.fetch = async (url, init) => {
      if (init?.body instanceof FormData) {
        const f = init.body.get('screenshot');
        const head = [...new Uint8Array(await f.slice(0, 3).arrayBuffer())];
        const bmp = await createImageBitmap(f);
        window.__forms.push({ type: f.type, size: f.size, head, w: bmp.width, h: bmp.height });
      }
      return realFetch(url, init);
    };
    el.getScreenshot = () => { window._shotCalls++; return new Promise(r => c.toBlob(r, 'image/png')); };
  }, attrs);
}

// What the form sent: the report, and the picture if it came as a form.
async function readSent(request) {
  const type = request.headers()['content-type'] || '';
  if (!type.startsWith('multipart/form-data')) return { report: JSON.parse(request.postData()), shot: null };
  const form = await new Response(request.postDataBuffer(), { headers: { 'content-type': type } }).formData();
  const shot = form.get('screenshot');
  return { report: JSON.parse(form.get('report')), shot: { type: shot.type, bytes: Buffer.from(await shot.arrayBuffer()) } };
}

async function fileReport(page, statuses = [201]) {
  const sent = [];
  await page.route('**/feedback', async route => {
    sent.push(await readSent(route.request()));
    const status = statuses[Math.min(sent.length - 1, statuses.length - 1)];
    await route.fulfill({ status, contentType: 'application/json',
      body: JSON.stringify(status === 201 ? { issueNumber: 9, issueUrl: 'https://github.com/test/repo/issues/9' } : { error: 'Report too large' }) });
  });
  await page.evaluate(() => document.getElementById('shot').open());
  await page.waitForFunction(() => document.getElementById('shot').shadowRoot.querySelector('.popup.open'));
  await page.evaluate(() => {
    const sr = document.getElementById('shot').shadowRoot;
    const t = sr.querySelector('#ghf-title'); t.value = 'Stuck'; t.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return { sent: () => sent[sent.length - 1], all: () => sent };
}

const submitted = (page) => page.waitForFunction(() =>
  document.getElementById('shot').shadowRoot.querySelector('.success-msg')?.style.display === 'block', null, { timeout: 8000 });

test.describe('proxy mode screenshots', () => {
  test.beforeEach(async ({ page }) => { await page.goto(FIXTURE); });

  test('send-screenshot shows the thumbnail and sends a smaller JPEG', async ({ page }) => {
    await addForm(page, 'send-screenshot');
    const r = await fileReport(page);
    await page.waitForFunction(() => !document.getElementById('shot').shadowRoot.querySelector('.shot').hidden);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    const { report, shot } = r.sent();
    expect(report.title).toBe('Stuck');
    expect(shot).not.toBeNull();
    const [f] = await page.evaluate(() => window.__forms);
    expect(f.type).toBe('image/jpeg');
    expect(f.head).toEqual([0xFF, 0xD8, 0xFF]);
    expect(f.size).toBeGreaterThan(1000);
    expect(f.size).toBeLessThanOrEqual(800_000);
    expect([f.w, f.h]).toEqual([1280, 640]);
    expect(await page.evaluate(() => window._shotCalls)).toBe(1);
  });

  test('Remove leaves it out', async ({ page }) => {
    await addForm(page, 'send-screenshot');
    const r = await fileReport(page);
    await page.waitForFunction(() => !document.getElementById('shot').shadowRoot.querySelector('.shot').hidden);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.shot-remove').click());
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(r.sent().shot).toBeNull();
  });

  test('without send-screenshot, proxy mode never asks for one', async ({ page }) => {
    await addForm(page, '');
    const r = await fileReport(page);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(r.sent().shot).toBeNull();
    expect(await page.evaluate(() => window._shotCalls)).toBe(0);
  });

  for (const status of [413, 400]) test(`a backend that refuses the picture (${status}) still gets the report`, async ({ page }) => {
    await addForm(page, 'send-screenshot');
    const r = await fileReport(page, [status, 201]);
    await page.waitForFunction(() => !document.getElementById('shot').shadowRoot.querySelector('.shot').hidden);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(r.all().length).toBe(2);
    expect(r.all()[0].shot).not.toBeNull();
    expect(r.all()[1].shot).toBeNull();
    expect(r.all()[1].report.title).toBe('Stuck');
  });

  test('too many reports (429) is said, not retried without the picture', async ({ page }) => {
    await addForm(page, 'send-screenshot');
    const r = await fileReport(page, [429]);
    await page.waitForFunction(() => !document.getElementById('shot').shadowRoot.querySelector('.shot').hidden);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await page.waitForFunction(() => document.getElementById('shot').shadowRoot.querySelector('.error-msg.visible'));
    expect(r.all().length).toBe(1);
  });

  test('a picture that never comes doesn\'t hold the report up', async ({ page }) => {
    await addForm(page, 'send-screenshot');
    await page.evaluate(() => { document.getElementById('shot').getScreenshot = () => new Promise(() => {}); });
    const r = await fileReport(page);
    const t0 = Date.now();
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(r.sent().shot).toBeNull();
  });
});
