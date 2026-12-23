const { test, expect } = require('./fixtures');
const {
  evaluateInContentScript,
  setExtensionSettings,
  stubBuiltinTranslator,
  waitForContentReady,
} = require('./helpers');
const { waitForPageRoundEnd } = require('./float-ball-helpers');
const { startMockOpenAIServer } = require('./mock-openai-server');

const PAPER = 'https://arxiv.org/html/2401.00001v1';

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>A note on bounded sequences</title></head>
<body>
  <article class="ltx_document">
    <div class="ltx_authors"><span class="ltx_personname">Ada Example and Ben Sample</span></div>
    <section class="ltx_section">
      <div class="ltx_para"><p class="ltx_p" id="one-cite">The estimate follows from the classical maximum principle <cite class="ltx_cite ltx_citemacro_cite">[<a class="ltx_ref" href="#bib.bib3" title="">3</a>, Cor. 2]</cite>, and the constant depends only on the dimension of the domain.</p></div>
      <div class="ltx_para"><p class="ltx_p" id="two-refs">Both bounds are sharp, as the examples in <cite class="ltx_cite ltx_citemacro_cite">[<a class="ltx_ref" href="#bib.bib1" title="">1</a>, <a class="ltx_ref" href="#bib.bib4" title="">4</a>]</cite> show for every dimension greater than two.</p></div>
      <div class="ltx_para"><p class="ltx_p" id="no-cite">A bounded monotone sequence of real numbers always converges to a finite limit.</p></div>
    </section>
    <section class="ltx_bibliography">
      <ul class="ltx_biblist">
        <li class="ltx_bibitem" id="bib.bib1"><span class="ltx_bibblock">A. Example. Bounded sequences and their limits. 2001.</span></li>
        <li class="ltx_bibitem" id="bib.bib3"><span class="ltx_bibblock">B. Sample. Maximum principles. 2003.</span></li>
        <li class="ltx_bibitem" id="bib.bib4"><span class="ltx_bibblock">C. Example. Sharp constants. 2005.</span></li>
      </ul>
    </section>
  </article>
</body></html>`;

const CITED = [
  { id: 'one-cite', hrefs: ['#bib.bib3'], cite: '[3, Cor. 2]' },
  { id: 'two-refs', hrefs: ['#bib.bib1', '#bib.bib4'], cite: '[1, 4]' },
];

function translationOf(page, id) {
  return page.locator(`#${id} + .ai-translator-inline-block`);
}

test.describe('arXiv HTML paper citations', () => {
  let mock;

  test.beforeEach(async () => {
    mock = await startMockOpenAIServer();
  });

  test.afterEach(async () => {
    await mock.close();
  });

  test('a citation reaches the built-in engine as a kept part and comes back whole, links included', async ({ page, context }) => {
    await context.route('https://arxiv.org/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: PAGE }));
    await setExtensionSettings(page, {
      apiEndpoint: mock.endpoint,
      apiKey: 'test-key',
      modelName: 'gpt-4.1-mini',
      targetLang: 'zh-CN',
      skipTargetLanguageText: false,
      translationStyle: 'underline',
      translationEngine: 'builtin',
      autoTranslateEngine: 'builtin',
      autoTranslate: false,
    });

    await page.goto(PAPER);
    await waitForContentReady(page);
    await stubBuiltinTranslator(page);
    const paragraphs = await page.locator('p.ltx_p').count();
    await page.click('#ai-translator-float-ball', { position: { x: 18, y: 18 } });
    for (const id of ['one-cite', 'two-refs', 'no-cite']) await expect(translationOf(page, id)).toContainText('[B]');
    await waitForPageRoundEnd(page);

    const sent = await evaluateInContentScript(context, page, 'self.__builtinTexts');
    expect([...sent].sort().join('\n') + '\n').toMatchSnapshot('builtin-texts.txt');

    for (const { id, hrefs, cite } of CITED) {
      const cites = translationOf(page, id).locator('cite.ltx_cite');
      await expect(cites).toHaveCount(1);
      await expect(cites).toHaveText(cite);
      expect(await cites.locator('a.ltx_ref').evaluateAll((links) => links.map((a) => a.getAttribute('href')))).toEqual(hrefs);
    }
    await expect(page.locator('.ai-translator-inline-block')).toHaveCount(paragraphs);
    await expect(page.locator('.ai-translator-failed')).toHaveCount(0);
    expect(mock.sentTexts).toEqual([]);
  });
});
