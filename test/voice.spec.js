import { test, expect } from '@playwright/test';

// Speaking the report (the voice attribute), with a pretend speech-to-text:
// window.__say(text, final) sends what it "heard"; __fail(error) an error.
const FIXTURE = '/test/fixtures/test-page.html';

const fakeSpeech = () => {
  window.__recs = [];
  class FakeRecognition {
    constructor() { this.results = []; window.__recs.push(this); this.state = 'new'; }
    start() { if (this.state !== 'new') throw new Error('InvalidStateError'); this.state = 'listening'; window.__rec = this; }
    stop() { if (this.state !== 'listening') return; this.state = 'stopped'; setTimeout(() => this.onend?.(), 10); }
    abort() { this.state = 'aborted'; setTimeout(() => this.onend?.(), 10); }
  }
  window.SpeechRecognition = window.webkitSpeechRecognition = FakeRecognition;
  window.__say = (text, final = true) => {
    const r = window.__rec;
    const last = r.results[r.results.length - 1];
    if (last && !last.isFinal) r.results.pop();
    const res = [{ transcript: text }]; res.isFinal = final;
    r.results.push(res);
    r.onresult?.({ results: r.results });
  };
  window.__fail = (error) => { window.__rec.onerror?.({ error }); window.__rec.stop(); };
};

async function addForm(page, attrs = 'voice') {
  await page.evaluate((attrs) => {
    document.body.insertAdjacentHTML('beforeend', `<gh-feedback id="v" repo="test/repo" endpoint="/feedback" trigger="none" ${attrs}></gh-feedback>`);
  }, attrs);
  await page.evaluate(() => document.getElementById('v').open());
  await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.popup.open'));
}
const q = (page, sel, prop) => page.evaluate(([sel, prop]) => document.getElementById('v').shadowRoot.querySelector(sel)?.[prop], [sel, prop]);
const click = (page, sel) => page.evaluate((sel) => document.getElementById('v').shadowRoot.querySelector(sel).click(), sel);

test.describe('voice', () => {
  test.beforeEach(async ({ page }) => { await page.addInitScript(fakeSpeech); await page.goto(FIXTURE); });

  test('Speak fills the description as it hears, and an empty title from the first sentence', async ({ page }) => {
    await addForm(page);
    expect(await q(page, '.voice-note', 'textContent')).toMatch(/may send what you say to its maker/);
    await click(page, '.voice-btn');
    expect(await q(page, '.voice-btn', 'className')).toMatch(/listening/);
    expect(await q(page, '.voice-btn', 'ariaPressed')).toBeNull();
    expect(await page.evaluate(() => document.getElementById('v').shadowRoot.querySelector('.voice-btn').getAttribute('aria-describedby'))).toBe('ghf-voice-note');
    expect(await page.evaluate(() => document.getElementById('v').isListening)).toBe(true);
    await page.evaluate(() => window.__say('I fell through the floor', false));
    expect(await q(page, '#ghf-desc', 'value')).toBe('I fell through the floor');
    await page.evaluate(() => window.__say('I fell through the floor on level two. It was near the big tree.'));
    expect(await q(page, '#ghf-desc', 'value')).toBe('I fell through the floor on level two. It was near the big tree.');
    expect(await q(page, '#ghf-title', 'value')).toBe('I fell through the floor on level two');
    expect(await q(page, '.char-count', 'textContent')).toMatch(/^6\d \/ 2000$/);
    await click(page, '.voice-btn');
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '.voice-label', 'textContent')).toBe('Speak');
    // A typed title is never replaced; speaking again adds to what's there.
    await page.evaluate(() => { const t = document.getElementById('v').shadowRoot.querySelector('#ghf-title'); t.value = 'Fell through'; });
    await click(page, '.voice-btn');
    await page.evaluate(() => window.__say('Also the music stopped.'));
    expect(await q(page, '#ghf-desc', 'value')).toBe('I fell through the floor on level two. It was near the big tree. Also the music stopped.');
    expect(await q(page, '#ghf-title', 'value')).toBe('Fell through');
  });

  test('the words go with the report, even sent mid-sentence', async ({ page }) => {
    let sent = null;
    await page.route('**/feedback', async (route) => {
      sent = JSON.parse(route.request().postData());
      await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ issueNumber: 3, issueUrl: 'https://github.com/test/repo/issues/3' }) });
    });
    await addForm(page);
    await page.evaluate(() => document.getElementById('v').startVoice());
    await page.evaluate(() => window.__say('The boss never appears', false));
    await click(page, '.submit-btn');
    await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.success-msg')?.style.display === 'block');
    expect(sent.title).toBe('The boss never appears');
    expect(sent.description).toBe('The boss never appears');
    expect(await page.evaluate(() => document.getElementById('v').isListening)).toBe(false);
    expect(await page.evaluate(() => window.__recs[0].state)).toBe('aborted');
  });

  test('closing stops listening, and nothing heard later lands in the form', async ({ page }) => {
    await addForm(page);
    const events = [];
    await page.exposeFunction('__ev', (d) => events.push(d));
    await page.evaluate(() => document.getElementById('v').addEventListener('gh-feedback:voice', (e) => window.__ev(e.detail.listening)));
    await page.evaluate(() => document.getElementById('v').startVoice());
    await page.evaluate(() => document.getElementById('v').close());
    expect(await page.evaluate(() => window.__recs[0].state)).toBe('aborted');
    await page.evaluate(() => window.__say('too late'));
    await page.evaluate(() => document.getElementById('v').open());
    expect(await q(page, '#ghf-desc', 'value')).not.toContain('too late');
    expect(events).toEqual([true, false]);
  });

  test('says plainly when the microphone is blocked', async ({ page }) => {
    await addForm(page);
    await click(page, '.voice-btn');
    await page.evaluate(() => window.__fail('not-allowed'));
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '.error-msg', 'textContent')).toMatch(/microphone is blocked/);
    // no-speech is quiet.
    await click(page, '.error-msg');
    await click(page, '.voice-btn');
    await page.evaluate(() => { document.getElementById('v').shadowRoot.querySelector('.error-msg').textContent = ''; window.__fail('no-speech'); });
    expect(await q(page, '.error-msg', 'textContent')).toBe('');
  });

  test('no button without the voice attribute, or where the browser can\'t', async ({ page }) => {
    await addForm(page, '');
    expect(await q(page, '.voice-btn', 'tagName')).toBeUndefined();
    expect(await page.evaluate(() => document.getElementById('v').startVoice())).toBe(false);
    await page.evaluate(() => { document.getElementById('v').remove(); delete window.SpeechRecognition; delete window.webkitSpeechRecognition; });
    await addForm(page, 'voice');
    expect(await q(page, '.voice-btn', 'tagName')).toBeUndefined();
    expect(await page.evaluate(() => document.getElementById('v').canSpeak)).toBe(false);
  });

  test('voice-lang, else the page\'s language', async ({ page }) => {
    await page.evaluate(() => { document.documentElement.lang = 'fr-FR'; });
    await addForm(page);
    await page.evaluate(() => document.getElementById('v').startVoice());
    expect(await page.evaluate(() => window.__rec.lang)).toBe('fr-FR');
    await page.evaluate(() => { const v = document.getElementById('v'); v.close(); v.setAttribute('voice-lang', 'de-DE'); v.open(); v.startVoice(); });
    expect(await page.evaluate(() => window.__rec.lang)).toBe('de-DE');
  });

  test('typing while it listens stops it, and nothing heard later undoes the typing', async ({ page }) => {
    await addForm(page);
    await click(page, '.voice-btn');
    await page.evaluate(() => window.__say('I fell thru the flor', false));
    await page.locator('gh-feedback#v').locator('#ghf-desc').press('End');
    await page.locator('gh-feedback#v').locator('#ghf-desc').pressSequentially('!');
    expect(await page.evaluate(() => window.__recs[0].state)).toBe('stopped');
    await page.evaluate(() => window.__say('I fell through the floor'));
    expect(await q(page, '#ghf-desc', 'value')).toBe('I fell thru the flor!');
  });

  test('words from separate results are spaced, and a browser with no service behind it hides Speak', async ({ page }) => {
    await addForm(page);
    await click(page, '.voice-btn');
    await page.evaluate(() => {
      const r = window.__rec;
      const a = [{ transcript: 'I fell through the floor.' }]; a.isFinal = true;
      const b = [{ transcript: 'It was near the tree' }]; b.isFinal = true;
      r.onresult({ results: [a, b] });
    });
    expect(await q(page, '#ghf-desc', 'value')).toBe('I fell through the floor. It was near the tree');
    await page.evaluate(() => window.__fail('network'));
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '.error-msg', 'textContent')).toMatch(/isn't working in this browser: type your report instead/);
    expect(await q(page, '.voice-row', 'hidden')).toBe(true);
    expect(await page.evaluate(() => document.getElementById('v').canSpeak)).toBe(false);
  });
});
