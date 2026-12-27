import { test, expect } from '@playwright/test';

// The gamepad attribute: the form used with only a controller. A pretend pad:
// __pad.press(i) / __pad.release(i), __pad.id for its name.
const FIXTURE = '/test/fixtures/test-page.html';

const fakes = () => {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
  window.__pad = { id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e)', mapping: 'standard', buttons, axes: [0, 0, 0, 0], connected: true,
    press(i) { buttons[i].pressed = true; buttons[i].value = 1; }, release(i) { buttons[i].pressed = false; buttons[i].value = 0; } };
  window.__reads = 0;   // how many times the form has looked at the controller
  navigator.getGamepads = () => { window.__reads++; return [window.__pad, null, null, null]; };
  window.__recs = [];
  window.SpeechRecognition = window.webkitSpeechRecognition = class {
    constructor() { this.state = 'new'; window.__recs.push(this); window.__rec = this; }
    start() { this.state = 'listening'; }
    stop() { this.state = 'stopped'; setTimeout(() => this.onend?.(), 10); }
    abort() { this.state = 'aborted'; setTimeout(() => this.onend?.(), 10); }
  };
};

async function addForm(page, attrs = 'gamepad voice') {
  await page.evaluate((attrs) => {
    document.body.insertAdjacentHTML('beforeend', `<gh-feedback id="v" repo="test/repo" endpoint="/feedback" trigger="none" ${attrs}></gh-feedback>`);
    document.getElementById('v').open();
  }, attrs);
  await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.popup.open'));
  await frames(page);
}
// Wait until the form has looked at the controller n more times (frames vary by browser).
// (A closed form stops looking, so after half a second it stops waiting.)
const frames = async (page, n = 3) => {
  const start = await page.evaluate(() => [window.__reads, Date.now()]);
  await page.waitForFunction(([s, t, n]) => window.__reads >= s + n || Date.now() - t > 500, [...start, n]);
};
// A press held for a few looks, then let go.
async function tap(page, i) {
  await page.evaluate((i) => window.__pad.press(i), i);
  await frames(page);
  await page.evaluate((i) => window.__pad.release(i), i);
  await frames(page);
}
const q = (page, sel, prop) => page.evaluate(([sel, prop]) => document.getElementById('v').shadowRoot.querySelector(sel)?.[prop], [sel, prop]);
const active = (page) => page.evaluate(() => { const a = document.getElementById('v').shadowRoot.activeElement; return a && (a.id || a.className); });

test.describe('gamepad', () => {
  test.beforeEach(async ({ page }) => { await page.addInitScript(fakes); await page.goto(FIXTURE); });

  test('shows the buttons, in the controller\'s own names', async ({ page }) => {
    await addForm(page);
    expect(await q(page, '.pad-hints', 'hidden')).toBe(false);
    expect(await q(page, '.pad-hints', 'textContent')).toBe('Hold Y to talk · A to press · X to clear · Menu to send · B to close');
    await page.evaluate(() => { document.getElementById('v').close(); window.__pad.id = 'DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)'; });
    await page.evaluate(() => document.getElementById('v').open());
    await frames(page);
    expect(await q(page, '.pad-hints', 'textContent')).toBe('Hold △ to talk · ✕ to press · □ to clear · Options to send · ○ to close');
  });

  test('hold Y to talk, Start to send: a whole report with only a controller', async ({ page }) => {
    let sent = null;
    await page.route('**/feedback', async (route) => {
      sent = JSON.parse(route.request().postData());
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ issueNumber: 4, issueUrl: 'https://github.com/test/repo/issues/4' }) });
    });
    await addForm(page);
    await page.evaluate(() => window.__pad.press(3));
    await page.waitForFunction(() => document.getElementById('v').isListening);
    await page.evaluate(() => { const r = [{ transcript: 'The boss gets stuck in the wall.' }]; r.isFinal = true; window.__rec.onresult({ results: [r] }); });
    await page.evaluate(() => window.__pad.release(3));
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await page.evaluate(() => window.__recs[0].state)).toBe('stopped');
    await tap(page, 9);
    await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.success-msg')?.style.display === 'block');
    expect(sent.title).toBe('The boss gets stuck in the wall');
    expect(sent.description).toBe('The boss gets stuck in the wall.');
    await tap(page, 9);  // Start again closes the "filed" screen
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(false);
  });

  test('the d-pad moves between the parts, with a ring, and A presses', async ({ page }) => {
    await addForm(page);
    const seen = [];
    for (let k = 0; k < 4; k++) { await tap(page, 13); seen.push(await active(page)); }
    expect(new Set(seen).size).toBe(4);
    expect(await page.evaluate(() => document.getElementById('v').shadowRoot.querySelectorAll('.pad-focus').length)).toBe(1);
    // Up goes back the way it came.
    await tap(page, 12);
    expect(await active(page)).toBe(seen[2]);
    // Find the Feature pill and press it.
    for (let k = 0; k < 20 && !(await page.evaluate(() => document.getElementById('v').shadowRoot.activeElement?.dataset?.type === 'feature')); k++) await tap(page, 13);
    await tap(page, 0);
    expect(await page.evaluate(() => document.getElementById('v').shadowRoot.querySelector('.type-pill.active').dataset.type)).toBe('feature');
  });

  test('X clears the title made from the words too, never a typed one', async ({ page }) => {
    await addForm(page);
    const say = (t) => page.evaluate((t) => { const v = document.getElementById('v'); v.startVoice(); const r = [{ transcript: t }]; r.isFinal = true; window.__rec.onresult({ results: [r] }); v.stopVoice(); }, t);
    const idle = () => page.waitForFunction(() => !document.getElementById('v').isListening);
    await say('testing one two'); await idle();
    expect(await q(page, '#ghf-title', 'value')).toBe('testing one two');
    await tap(page, 2);
    expect(await q(page, '#ghf-title', 'value')).toBe('');
    await say('the boss never dies'); await idle();
    expect(await q(page, '#ghf-title', 'value')).toBe('the boss never dies');
    await page.evaluate(() => { document.getElementById('v').shadowRoot.querySelector('#ghf-title').value = 'Mine'; });
    await tap(page, 2);
    expect(await q(page, '#ghf-title', 'value')).toBe('Mine');
  });

  test('A on a button that closes the form closes it as it\'s let go, so the page never takes it as a press', async ({ page }) => {
    await page.route('**/feedback', (route) => route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ issueNumber: 3, issueUrl: 'https://github.com/test/repo/issues/3' }) }));
    await addForm(page);
    const isOpen = () => page.evaluate(() => document.getElementById('v').isOpen);
    for (const done of [false, true]) {
      if (done) {
        await page.evaluate(() => { const v = document.getElementById('v'); v.open(); v.shadowRoot.querySelector('#ghf-title').value = 'x'; v.shadowRoot.querySelector('.submit-btn').click(); });
        await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.success-msg')?.style.display === 'block');
      }
      await frames(page);
      await page.evaluate((done) => { const s = document.getElementById('v').shadowRoot, all = s.querySelectorAll('[data-closes]'); (done ? all[all.length - 1] : all[0]).focus(); }, done);
      await page.evaluate(() => window.__pad.press(0));
      await frames(page);
      expect(await isOpen()).toBe(true);
      await page.evaluate(() => window.__pad.release(0));
      await page.waitForFunction(() => !document.getElementById('v').isOpen);
    }
  });

  test('X clears the description, B closes, and the press that opened it does nothing', async ({ page }) => {
    await page.evaluate(() => window.__pad.press(0));       // A held as the form opens (it opened it)
    await addForm(page);
    await page.evaluate(() => window.__pad.release(0));
    await frames(page);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(true);
    // Nor does a B held as it opened, when it's let go.
    await page.evaluate(() => { const v = document.getElementById('v'); v.close(); window.__pad.press(1); v.open(); });
    await frames(page);
    await page.evaluate(() => window.__pad.release(1));
    await frames(page);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(true);
    await page.evaluate(() => { const d = document.getElementById('v').shadowRoot.querySelector('#ghf-desc'); d.value = 'misheard words'; });
    await tap(page, 2);
    expect(await q(page, '#ghf-desc', 'value')).toBe('');
    await tap(page, 1);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(false);
  });

  test('without the gamepad attribute, the controller does nothing in the form', async ({ page }) => {
    await addForm(page, 'voice');
    expect(await q(page, '.pad-hints', 'tagName')).toBeUndefined();
    await tap(page, 1);
    await tap(page, 3);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(true);
    expect(await page.evaluate(() => window.__recs.length)).toBe(0);
  });

  test('Nintendo names by position, B closes only as it\'s let go, and other layouts are ignored', async ({ page }) => {
    await page.evaluate(() => { window.__pad.id = 'Pro Controller (STANDARD GAMEPAD Vendor: 057e Product: 2009)'; });
    await addForm(page);
    expect(await q(page, '.pad-hints', 'textContent')).toBe('Hold X to talk · B to press · Y to clear · + to send · A to close');
    await page.evaluate(() => window.__pad.press(1));
    await frames(page);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(true);
    await page.evaluate(() => window.__pad.release(1));
    await frames(page);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(false);
    // A controller without the standard layout does nothing in the form.
    await page.evaluate(() => { window.__pad.mapping = ''; document.getElementById('v').open(); });
    await frames(page);
    await tap(page, 1);
    expect(await page.evaluate(() => document.getElementById('v').isOpen)).toBe(true);
  });

  test('X while speaking only stops it; the "filed" screen names its buttons', async ({ page }) => {
    await page.route('**/feedback', (route) => route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ issueNumber: 5, issueUrl: 'https://github.com/test/repo/issues/5' }) }));
    await addForm(page);
    await page.evaluate(() => { document.getElementById('v').shadowRoot.querySelector('#ghf-desc').value = 'Keep this. '; document.getElementById('v').startVoice(); });
    await tap(page, 2);
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '#ghf-desc', 'value')).toBe('Keep this. ');
    await page.evaluate(() => { document.getElementById('v').shadowRoot.querySelector('#ghf-title').value = 'A title'; });
    await tap(page, 9);
    await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.success-msg')?.style.display === 'block');
    expect(await q(page, '.pad-done', 'textContent')).toBe('Menu or B to close');
  });
});
