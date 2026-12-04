const { test, expect } = require('./fixtures');
const {
  evaluateInContentScript,
  setExtensionSettings,
  stubBuiltinTranslator,
  waitForContentReady,
} = require('./helpers');
const { waitForPageRoundEnd, ROUND_END_BAR } = require('./float-ball-helpers');
const { startMockOpenAIServer } = require('./mock-openai-server');

const MATH = '<math><mi>x</mi><mo>=</mo><mn>1</mn></math>';

const LOSING = [
  { id: 'lose-1', text: `Lemma A states that the map ${MATH} is continuous on the closed interval.` },
  { id: 'lose-2', text: `Lemma B shows that the value ${MATH} is attained at an interior point.` },
  { id: 'lose-3', text: `Lemma C gives the bound ${MATH} for every point of the interval.` },
];

const KEEPING = [
  'A bounded monotone sequence of real numbers always converges to a finite limit.',
  `The same holds for the sequence ${MATH} once its terms are known to be bounded.`,
  'Every closed and bounded interval of real numbers is compact.',
  'A continuous function on a compact interval attains its maximum value.',
  `The derivative of the identity map ${MATH} is constant on the whole line.`,
  'Uniform limits of continuous functions are again continuous functions.',
  'A Cauchy sequence of real numbers converges because the real line is complete.',
  'The intermediate value theorem follows from the connectedness of the interval.',
  `A polynomial such as ${MATH} is differentiable at every point of the line.`,
  'Every convergent sequence of real numbers is bounded above and below.',
  'The composition of two continuous maps is a continuous map as well.',
  'A monotone function on an interval has at most countably many jumps.',
].map((text, i) => ({ id: `keep-${i + 1}`, text }));

function baseSettings(endpoint) {
  return {
    apiEndpoint: endpoint,
    apiKey: 'test-key',
    modelName: 'gpt-4.1-mini',
    targetLang: 'zh-CN',
    skipTargetLanguageText: false,
    translationStyle: 'underline',
    translationEngine: 'builtin',
    autoTranslateEngine: 'builtin',
  };
}

function pageOf(paragraphs) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Placeholder loss round</title></head>
<body>
${paragraphs.map(({ id, text }) => `  <p id="${id}">${text}</p>`).join('\n')}
</body></html>`;
}

function outcomes(page, ids) {
  return page.evaluate((ids) => ids.map((id) => {
    const next = document.getElementById(id).nextElementSibling;
    if (next && next.matches('.ai-translator-failed')) return `${id}: failed: ${next.title}`;
    if (next && next.matches('.ai-translator-inline-block')) return `${id}: translated: ${next.textContent.trim()}`;
    return `${id}: untouched`;
  }), ids);
}

async function roundEndBar(page) {
  const bar = page.locator(ROUND_END_BAR);
  const state = await bar.evaluate((el) => ['success', 'info', 'error']
    .find((name) => el.classList.contains(`ai-translator-progress-${name}-state`)));
  const text = (await bar.locator('.ai-translator-progress-content').textContent()).trim();
  return { state, text };
}

function record(rows, bar) {
  return [...rows, `bar: ${bar.state}: ${bar.text}`].join('\n') + '\n';
}

async function translateByHand(page, context, { url, body, dropPlaceholdersIn }) {
  await context.route(`${new URL(url).origin}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body }));
  await page.goto(url);
  await waitForContentReady(page);
  await stubBuiltinTranslator(page, { dropPlaceholdersIn });
  await page.click('#ai-translator-float-ball', { position: { x: 18, y: 18 } });
  await waitForPageRoundEnd(page);
  return roundEndBar(page);
}

test.describe('built-in engine losing kept parts in some passages', () => {
  let mock;

  test.beforeEach(async ({ page }) => {
    mock = await startMockOpenAIServer();
    await setExtensionSettings(page, { ...baseSettings(mock.endpoint), autoTranslate: false });
  });

  test.afterEach(async () => {
    await mock.close();
  });

  test('three passages that lose their formula fail on their own and the round goes on to translate the rest', async ({ page, context }) => {
    const paragraphs = [...LOSING, ...KEEPING];
    const bar = await translateByHand(page, context, {
      url: 'https://placeholder-loss.test/doc',
      body: pageOf(paragraphs),
      dropPlaceholdersIn: ['Lemma A', 'Lemma B', 'Lemma C'],
    });
    const rows = await outcomes(page, paragraphs.map(({ id }) => id));

    expect(record(rows, bar)).toMatchSnapshot('outcomes.txt');
    expect(bar.state).not.toBe('error');
    await expect(page.locator('.ai-translator-failed')).toHaveCount(LOSING.length);
    for (const { id } of KEEPING) {
      await expect(page.locator(`#${id} + .ai-translator-inline-block:not(.ai-translator-failed)`)).toContainText('[B]');
    }
    expect(await evaluateInContentScript(context, page, 'self.__builtinCalls')).toBeLessThanOrEqual(2 * paragraphs.length);
    expect(mock.sentTexts).toEqual([]);
  });

  test('on an always-translate site the passages that lose their formula are given up on their own and the rest are translated', async ({ page, context }) => {
    const paragraphs = [...LOSING, ...KEEPING];
    const url = 'https://placeholder-loss-auto.test/doc';
    await context.route(`${new URL(url).origin}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: pageOf(paragraphs) }));
    await page.goto(url);
    await waitForContentReady(page);
    await stubBuiltinTranslator(page, { dropPlaceholdersIn: ['Lemma A', 'Lemma B', 'Lemma C'] });
    await setExtensionSettings(page, { ...baseSettings(mock.endpoint), autoTranslate: true, siteRules: { [new URL(url).host]: 'always' } });
    const autoState = () => evaluateInContentScript(context, page, 'window.AI_TRANSLATOR_CONTENT.autoTranslate.state()');
    await expect.poll(async () => {
      const { status, queued, gaveUp } = await autoState();
      return status === 'error' || (status === 'idle' && queued === 0 && gaveUp >= LOSING.length);
    }, { timeout: 60000 }).toBe(true);
    const { status, gaveUp } = await autoState();
    const rows = await outcomes(page, paragraphs.map(({ id }) => id));

    expect([...rows, `auto: ${status}, gave up on ${gaveUp}`].join('\n') + '\n').toMatchSnapshot('auto-outcomes.txt');
    expect(await evaluateInContentScript(context, page, 'self.__builtinCalls')).toBeLessThanOrEqual(2 * paragraphs.length);
    expect(mock.sentTexts).toEqual([]);
  });

  test('an arXiv passage whose citation the engine drops fails on its own, the others are translated', async ({ page, context }) => {
    const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>A note on bounded sequences</title></head>
<body>
  <div class="ltx_para"><p class="ltx_p" id="cited">The estimate follows from the classical maximum principle <cite class="ltx_cite ltx_citemacro_cite">[<a class="ltx_ref" href="#bib.bib3" title="">3</a>, Cor. 2]</cite>, and the constant depends only on the dimension.</p></div>
  <div class="ltx_para"><p class="ltx_p" id="plain-1">A bounded monotone sequence of real numbers always converges to a finite limit.</p></div>
  <div class="ltx_para"><p class="ltx_p" id="plain-2">Every closed and bounded interval of real numbers is compact.</p></div>
</body></html>`;
    const bar = await translateByHand(page, context, {
      url: 'https://arxiv.org/html/2401.00002v1',
      body,
      dropPlaceholdersIn: ['maximum principle'],
    });
    const rows = await outcomes(page, ['cited', 'plain-1', 'plain-2']);

    expect(record(rows, bar)).toMatchSnapshot('cite-dropped-outcomes.txt');
    expect(bar.state).not.toBe('error');
    expect(mock.sentTexts).toEqual([]);
  });
});
