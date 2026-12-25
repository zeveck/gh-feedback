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
    el.getScreenshot = () => { window._shotCalls++; return new Promise(r => c.toBlob(r, 'image/png')); };
  }, attrs);
}

async function fileReport(page) {
  let sent = null;
  await page.route('**/feedback', async route => {
    sent = JSON.parse(route.request().postData());
    await route.fulfill({ status: 201, contentType: 'application/json',
      body: JSON.stringify({ issueNumber: 9, issueUrl: 'https://github.com/test/repo/issues/9' }) });
  });
  await page.evaluate(() => document.getElementById('shot').open());
  await page.waitForFunction(() => document.getElementById('shot').shadowRoot.querySelector('.popup.open'));
  await page.evaluate(() => {
    const sr = document.getElementById('shot').shadowRoot;
    const t = sr.querySelector('#ghf-title'); t.value = 'Stuck'; t.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return { sent: () => sent };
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
    const shot = r.sent().screenshot;
    expect(shot).toMatch(/^data:image\/jpeg;base64,/);
    expect((shot.length - 23) * 3 / 4).toBeLessThanOrEqual(1_400_000);
    const size = await page.evaluate(async (u) => { const b = await createImageBitmap(await (await fetch(u)).blob()); return [b.width, b.height]; }, shot);
    expect(size).toEqual([1600, 800]);
    expect(await page.evaluate(() => window._shotCalls)).toBe(1);
  });

  test('Remove leaves it out', async ({ page }) => {
    await addForm(page, 'send-screenshot');
    const r = await fileReport(page);
    await page.waitForFunction(() => !document.getElementById('shot').shadowRoot.querySelector('.shot').hidden);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.shot-remove').click());
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(r.sent().screenshot).toBeUndefined();
  });

  test('without send-screenshot, proxy mode never asks for one', async ({ page }) => {
    await addForm(page, '');
    const r = await fileReport(page);
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(r.sent().screenshot).toBeUndefined();
    expect(await page.evaluate(() => window._shotCalls)).toBe(0);
  });

  test('a picture that never comes doesn\'t hold the report up', async ({ page }) => {
    await addForm(page, 'send-screenshot');
    await page.evaluate(() => { document.getElementById('shot').getScreenshot = () => new Promise(() => {}); });
    const r = await fileReport(page);
    const t0 = Date.now();
    await page.evaluate(() => document.getElementById('shot').shadowRoot.querySelector('.submit-btn').click());
    await submitted(page);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(r.sent().screenshot).toBeUndefined();
  });
});
