import { test, expect } from '@playwright/test';

// Text on the form's color is white, or dark where white would be hard to read.
const DARK = 'rgb(31, 35, 40)', WHITE = 'rgb(255, 255, 255)';

async function colors(page, attrs, theme = 'dark') {
  return page.evaluate(async ([attrs, theme]) => {
    document.body.insertAdjacentHTML('beforeend', `<gh-feedback id="tc" repo="test/repo" theme="${theme}" types="bug,feature" ${attrs}></gh-feedback>`);
    const el = document.getElementById('tc'), css = (s) => getComputedStyle(el.shadowRoot.querySelector(s)).color;
    el.open();
    await new Promise((r) => setTimeout(r, 300));
    const got = [css('.submit-btn'), css('.type-pill.active'), css('.trigger-btn, .fab')];
    el.remove();
    return got;
  }, [attrs, theme]);
}

test.beforeEach(({ page }) => page.goto('/test/fixtures/test-page.html'));

test('light colors get dark text, however they are written', async ({ page }) => {
  for (const c of ['#f7c948', '#fd4', 'gold', 'rgb(255, 217, 160)']) expect(await colors(page, `color="${c}"`), c).toEqual([DARK, DARK, DARK]);
  expect(await colors(page, 'color="#e0a030" trigger="fab"', 'light')).toEqual([DARK, DARK, DARK]);
});

test('colors that work with white keep it, and so does the default', async ({ page }) => {
  for (const a of ['', 'color="#b8461c"', 'color="#3f8a5a"', 'color="#b8862f"']) expect(await colors(page, a), a).toEqual([WHITE, WHITE, WHITE]);
});

test('popup-color picks its own text', async ({ page }) => {
  expect(await colors(page, 'color="#9e2a2b" popup-color="#f7c948"')).toEqual([DARK, DARK, WHITE]);
  expect(await colors(page, 'color="#f7c948" popup-color="#9e2a2b"')).toEqual([WHITE, WHITE, DARK]);
});

test("a page's own trigger text color wins", async ({ page }) => {
  await page.addStyleTag({ content: '#tc { --gh-feedback-fab-text: rgb(1, 2, 3); }' });
  expect((await colors(page, 'color="#f7c948" trigger="fab"'))[2]).toBe('rgb(1, 2, 3)');
});
