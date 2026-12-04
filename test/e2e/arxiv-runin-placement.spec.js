const { test, expect } = require('./fixtures');
const { setExtensionSettings, stubBuiltinTranslator, waitForContentReady } = require('./helpers');
const { waitForPageRoundEnd } = require('./float-ball-helpers');
const { startMockOpenAIServer } = require('./mock-openai-server');

const SITE = 'https://runin-placement.test';

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Run-in placement</title>
<style>
  body { font: 16px/1.5 serif; width: 640px; margin: 40px; }
  .ltx_title.ltx_runin { display: inline; font-size: 1em; margin: 0; }
  .ltx_runin+.ltx_para, .ltx_runin+.ltx_para p:first-child { display: inline; }
</style></head>
<body>
  <div class="ltx_theorem">
    <h6 class="ltx_title ltx_runin">Theorem 1.</h6>
    <div class="ltx_para">
      <p class="ltx_p" id="runin-p">Let the sequence be bounded and monotone on the whole interval. Then it converges to its least upper bound, and every subsequence converges to the same limit. The argument uses only the completeness of the real numbers.</p>
    </div>
  </div>
  <div class="ltx_para">
    <p class="ltx_p" id="block-p">A bounded monotone sequence of real numbers always has a limit, and the limit equals the supremum of its terms when the sequence is increasing.</p>
  </div>
  <div class="ltx_para">
    <p class="ltx_p" id="next-p">The same reasoning applies to decreasing sequences, with the infimum in place of the supremum.</p>
  </div>
  <p id="contents-p" style="display: contents">Every closed and bounded interval of real numbers is compact, so each sequence in it has a convergent subsequence.</p>
  <p id="after-contents-p">A continuous function on a compact interval attains both its maximum and its minimum value.</p>
</body></html>`;

async function serve(context) {
  await context.route(`${SITE}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: PAGE }));
}

function translationOf(page, id) {
  return page.locator(`#${id} + .ai-translator-inline-block`);
}

function sourceStyle(page, id) {
  return page.evaluate((id) => {
    const style = getComputedStyle(document.getElementById(id));
    return { display: style.display, marginBottom: parseFloat(style.marginBottom) };
  }, id);
}

function geometry(page, id, nextId) {
  return page.evaluate(([id, nextId]) => {
    const source = document.getElementById(id);
    const range = document.createRange();
    range.selectNodeContents(source);
    const lines = [...range.getClientRects()];
    const lastLineBottom = Math.max(...lines.map((rect) => rect.bottom));
    const translation = source.nextElementSibling.getBoundingClientRect();
    const next = nextId ? document.getElementById(nextId).getBoundingClientRect() : null;
    return {
      sourceToTranslation: translation.top - lastLineBottom,
      sourceBoxToTranslation: translation.top - source.getBoundingClientRect().bottom,
      translationToNext: next ? next.top - translation.bottom : null,
    };
  }, [id, nextId]);
}

test.describe('translation placed after a run-in paragraph', () => {
  let mock;

  test.beforeEach(async ({ page, context }) => {
    mock = await startMockOpenAIServer();
    await serve(context);
    await setExtensionSettings(page, {
      apiEndpoint: mock.endpoint,
      apiKey: 'test-key',
      modelName: 'gpt-4.1-mini',
      targetLang: 'zh-CN',
      skipTargetLanguageText: false,
      translationStyle: 'underline',
      translationEngine: 'builtin',
      autoTranslateEngine: 'builtin',
    });
    await page.goto(`${SITE}/doc`);
    await waitForContentReady(page);
    await stubBuiltinTranslator(page);
    await page.click('#ai-translator-float-ball', { position: { x: 18, y: 18 } });
    for (const id of ['runin-p', 'block-p', 'next-p', 'after-contents-p']) {
      await expect(translationOf(page, id)).toContainText('[B]');
    }
    await waitForPageRoundEnd(page);
  });

  test.afterEach(async () => {
    await mock.close();
  });

  test('an inline paragraph after a run-in title keeps its last line clear of the translation', async ({ page }) => {
    expect(await sourceStyle(page, 'runin-p')).toEqual({ display: 'inline', marginBottom: 16 });
    const { sourceToTranslation } = await geometry(page, 'runin-p', null);
    expect(sourceToTranslation).toBeGreaterThanOrEqual(0);
    expect(sourceToTranslation).toBeLessThanOrEqual(8);
  });

  test('a block paragraph keeps a small gap to its translation and its own margin to the next paragraph', async ({ page }) => {
    expect(await sourceStyle(page, 'block-p')).toEqual({ display: 'block', marginBottom: 16 });
    const { sourceBoxToTranslation, translationToNext } = await geometry(page, 'block-p', 'next-p');
    expect(Math.round(sourceBoxToTranslation)).toBe(2);
    expect(Math.round(translationToNext)).toBe(16);
  });

  test('a paragraph with display contents keeps its last line clear of the translation', async ({ page }) => {
    expect(await sourceStyle(page, 'contents-p')).toEqual({ display: 'contents', marginBottom: 16 });
    const { sourceToTranslation } = await geometry(page, 'contents-p', null);
    expect(sourceToTranslation).toBeGreaterThanOrEqual(0);
    expect(sourceToTranslation).toBeLessThanOrEqual(8);
  });
});
