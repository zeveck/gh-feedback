import { test, expect } from '@playwright/test';

// Speaking through the backend (voice-server), where the browser has no
// speech-to-text: a pretend microphone and recorder, and a stubbed /transcribe.
const FIXTURE = '/test/fixtures/test-page.html';

const fakeMic = () => {
  delete window.SpeechRecognition; delete window.webkitSpeechRecognition;
  window.__tracks = [];
  window.__micAnswer = 'yes';
  // On the prototype: WebKit doesn't keep a property set on navigator.mediaDevices itself.
  MediaDevices.prototype.getUserMedia = async () => {
    if (window.__micAnswer === 'no') throw new DOMException('denied', 'NotAllowedError');
    const track = { stopped: false, stop() { this.stopped = true; } };
    window.__tracks.push(track);
    return { getTracks: () => [track] };
  };
  // What was sent to /transcribe, read in the page (WebKit's test tooling can't
  // show a file body in an intercepted request).
  window.__sentAudio = [];
  const realFetch = window.fetch;
  window.fetch = async (url, init) => {
    if (String(url).includes('/transcribe') && init?.body instanceof Blob) window.__sentAudio.push({ type: init.body.type, text: await init.body.text() });
    return realFetch(url, init);
  };
  window.MediaRecorder = class {
    static isTypeSupported(t) { return t === 'audio/ogg;codecs=opus'; }
    constructor(stream, opts) { this.mimeType = opts?.mimeType || ''; this.state = 'inactive'; window.__recorder = this; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      setTimeout(() => { this.ondataavailable?.({ data: new Blob(['spoken-audio'], { type: this.mimeType }) }); this.onstop?.(); }, 10);
    }
  };
};

async function addForm(page, attrs) {
  await page.evaluate((attrs) => {
    document.body.insertAdjacentHTML('beforeend', `<gh-feedback id="v" repo="test/repo" endpoint="/feedback" trigger="none" voice ${attrs}></gh-feedback>`);
    document.getElementById('v').open();
  }, attrs);
  await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.popup.open'));
}
const q = (page, sel, prop) => page.evaluate(([sel, prop]) => document.getElementById('v').shadowRoot.querySelector(sel)?.[prop], [sel, prop]);
const click = (page, sel) => page.evaluate((sel) => document.getElementById('v').shadowRoot.querySelector(sel).click(), sel);

test.describe('voice through the backend', () => {
  test.beforeEach(async ({ page }) => { await page.addInitScript(fakeMic); await page.goto(FIXTURE); });

  test('records, sends it to /transcribe, and writes in what comes back', async ({ page }) => {
    let sent = null, release;
    const gate = new Promise((r) => { release = r; });
    await page.route('**/transcribe**', async (route) => {
      sent = { url: route.request().url(), type: route.request().headers()['content-type'], body: route.request().postData() };
      await gate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ text: 'The door on level three never opens. Even with the key.' }) });
    });
    await page.evaluate(() => { document.documentElement.lang = 'en-GB'; });
    await addForm(page, 'voice-server');
    expect(await q(page, '.voice-note', 'textContent')).toMatch(/recorded and sent to this site/);
    await click(page, '.voice-btn');
    await page.waitForFunction(() => window.__recorder?.state === 'recording');
    expect(await q(page, '.voice-label', 'textContent')).toBe('Stop');
    await click(page, '.voice-btn');
    await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('.voice-label').textContent === 'Writing it down…');
    expect(await q(page, '.voice-btn', 'disabled')).toBe(true);
    expect(await page.evaluate(() => window.__tracks[0].stopped)).toBe(true);
    release();
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(sent.url).toMatch(/\/transcribe\?lang=en-GB$/);
    expect(sent.type).toBe('audio/ogg');
    expect(await page.evaluate(() => window.__sentAudio)).toEqual([{ type: 'audio/ogg', text: 'spoken-audio' }]);
    expect(await q(page, '#ghf-desc', 'value')).toBe('The door on level three never opens. Even with the key.');
    expect(await q(page, '#ghf-title', 'value')).toBe('The door on level three never opens');
    expect(await q(page, '.voice-btn', 'disabled')).toBe(false);
    expect(await q(page, '.voice-label', 'textContent')).toBe('Speak');
  });

  test('closing while recording sends nothing and lets go of the microphone', async ({ page }) => {
    let calls = 0;
    await page.route('**/transcribe**', (route) => { calls++; route.fulfill({ status: 200, body: '{"text":"x"}' }); });
    await addForm(page, 'voice-server');
    await click(page, '.voice-btn');
    await page.waitForFunction(() => window.__recorder?.state === 'recording');
    await page.evaluate(() => document.getElementById('v').close());
    await page.waitForTimeout(100);
    expect(calls).toBe(0);
    expect(await page.evaluate(() => window.__tracks[0].stopped)).toBe(true);
    expect(await page.evaluate(() => document.getElementById('v').isListening)).toBe(false);
  });

  test('says why when it can\'t: a blocked microphone, too many, or no service', async ({ page }) => {
    await addForm(page, 'voice-server');
    await page.evaluate(() => { window.__micAnswer = 'no'; });
    await click(page, '.voice-btn');
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '.error-msg', 'textContent')).toMatch(/microphone is blocked/);
    await page.evaluate(() => { window.__micAnswer = 'yes'; });
    for (const [status, words] of [[429, /Too much speaking/], [503, /type your report instead/], [500, /Couldn't turn speech into text/]]) {
      await page.unroute('**/transcribe**');
      await page.route('**/transcribe**', (route) => route.fulfill({ status, contentType: 'application/json', body: '{"error":"x"}' }));
      await page.waitForFunction(() => { const v = document.getElementById('v'); return !v.isListening && !v.shadowRoot.querySelector('.voice-btn').disabled; });
      await page.evaluate(() => { window.__recorder = null; });
      await click(page, '.voice-btn');
      await page.waitForFunction(() => window.__recorder?.state === 'recording');
      await click(page, '.voice-btn');
      await page.waitForFunction(() => !document.getElementById('v').isListening);
      expect(await q(page, '.error-msg', 'textContent')).toMatch(words);
    }
  });

  test('the browser\'s own speech-to-text comes first, unless voice-server="always"', async ({ page }) => {
    await page.evaluate(() => { window.webkitSpeechRecognition = class { start() { window.__browserRec = true; } }; });
    await addForm(page, 'voice-server');
    await page.evaluate(() => document.getElementById('v').startVoice());
    expect(await page.evaluate(() => window.__browserRec)).toBe(true);
    await page.evaluate(() => { const v = document.getElementById('v'); v.remove(); });
    await addForm(page, 'voice-server="always"');
    await page.evaluate(() => document.getElementById('v').startVoice());
    await page.waitForFunction(() => window.__recorder?.state === 'recording');
  });

  test('no Speak button without voice-server where the browser can\'t, or in link mode', async ({ page }) => {
    await addForm(page, '');
    expect(await q(page, '.voice-btn', 'tagName')).toBeUndefined();
    await page.evaluate(() => {
      document.getElementById('v').remove();
      document.body.insertAdjacentHTML('beforeend', '<gh-feedback id="v" repo="test/repo" mode="link" trigger="none" voice voice-server></gh-feedback>');
    });
    expect(await q(page, '.voice-btn', 'tagName')).toBeUndefined();
  });

  test('a browser whose own speech-to-text never works hands over to the backend', async ({ page }) => {
    await page.route('**/transcribe**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"text":"Stuck on the ladder."}' }));
    await page.evaluate(() => {
      window.webkitSpeechRecognition = class { start() { setTimeout(() => { this.onerror?.({ error: 'network' }); this.onend?.(); }, 10); } stop() {} abort() {} };
    });
    await addForm(page, 'voice-server');
    expect(await q(page, '.voice-note', 'textContent')).toMatch(/Your browser may send/);
    await click(page, '.voice-btn');
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '.error-msg', 'textContent')).toMatch(/press Speak again to send it to this site/);
    expect(await q(page, '.voice-note', 'textContent')).toMatch(/recorded and sent to this site/);
    await click(page, '.voice-btn');
    await page.waitForFunction(() => window.__recorder?.state === 'recording');
    await click(page, '.voice-btn');
    await page.waitForFunction(() => document.getElementById('v').shadowRoot.querySelector('#ghf-desc').value === 'Stuck on the ladder.');
  });

  test('no microphone at all is said as that', async ({ page }) => {
    await page.evaluate(() => { MediaDevices.prototype.getUserMedia = async () => { throw new DOMException('Invalid constraint', 'OverconstrainedError'); }; });
    await addForm(page, 'voice-server');
    await click(page, '.voice-btn');
    await page.waitForFunction(() => !document.getElementById('v').isListening);
    expect(await q(page, '.error-msg', 'textContent')).toBe('No microphone was found.');
  });
});
