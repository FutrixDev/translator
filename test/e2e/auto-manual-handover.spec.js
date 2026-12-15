const { test, expect } = require('./fixtures');
const {
  evaluateInContentScript,
  openFloatBallMenu,
  setExtensionSettings,
  waitForContentReady,
} = require('./helpers');
const { waitForPageRoundEnd } = require('./float-ball-helpers');
const { serveHtml } = require('./served-page-helpers');

const HOST = 'handover.test';
const URL_ = `https://${HOST}/notes`;

const PARAGRAPHS = [
  'The ferry leaves the northern pier every morning at a quarter past six.',
  'Passengers who miss it can wait for the afternoon crossing instead.',
  'The bakery on the quay opens before the first boat comes in.',
  'Its rye loaves sell out long before the market stalls are set up.',
  'A narrow lane climbs from the harbour to the old lighthouse.',
  'Visitors can climb the spiral stairs on weekend afternoons.',
  'The lighthouse keeper still records the weather twice a day.',
  'Those notebooks go back more than eighty years.',
  'In spring the cliffs are covered in small yellow flowers.',
  'Seabirds nest on the ledges just below the walking path.',
  'The village library lends tide tables and walking maps.',
  'It closes early on Wednesdays for the reading group.',
];

const LATER = [
  'A new cafe opened next to the ticket office this week.',
  'It serves soup and bread to people waiting for the ferry.',
  'The owner used to fish from the same harbour.',
  'On rainy days the tables fill up before noon.',
  'The harbour master paints the bollards every autumn.',
  'Children race paper boats along the canal on Sundays.',
  'A small museum displays old nets and wooden floats.',
  'The bus to the next village stops by the post office.',
  'Fresh mussels are sold from a cart near the slipway.',
  'The sailing club repairs its dinghies in the winter shed.',
  'Evening walks along the breakwater are popular in summer.',
  'The church bell rings once at noon and once at six.',
];

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Harbour notes</title></head><body>
${PARAGRAPHS.map((text, i) => `<div id="box-${i}"><p id="p-${i}">${text}</p></div>`).join('\n')}
</body></html>`;

const EMBED_URL = 'https://handover-embed.test/comments';
const FRAMED_URL = `https://${HOST}/framed`;
const COMMENTS = PARAGRAPHS.slice(1, 9);
const FRAMED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Harbour notes</title></head><body>
<p id="top-lead">${PARAGRAPHS[0]}</p>
<iframe id="embed" src="${EMBED_URL}" width="640" height="600" style="border:0;display:block"></iframe>
</body></html>`;
const EMBED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Comments</title></head><body>
${COMMENTS.map((text, i) => `<div id="c-${i}"><p>${text}</p></div>`).join('\n')}
</body></html>`;

const AUTO_IN_FLIGHT = 4;

const PAGE_SETTINGS = Object.freeze({
  targetLang: 'zh-CN',
  skipTargetLanguageText: false,
  translationStyle: 'underline',
});

async function selectHeldBuiltinAfterLoad(context, page, { hold, siteRules = {} }) {
  await evaluateInContentScript(context, page, `(() => {
    self.__builtinTexts = [];
    self.__builtinDone = 0;
    self.__held = [];
    self.__hold = ${JSON.stringify(hold)};
    self.__releaseBuiltin = () => {
      self.__hold = false;
      for (const resolve of self.__held.splice(0)) resolve();
    };
    self.Translator = {
      availability: async () => 'available',
      create: async () => ({
        translate: async (text) => {
          self.__builtinTexts.push(text);
          if (self.__hold) await new Promise((resolve) => self.__held.push(resolve));
          self.__builtinDone += 1;
          return '[B] ' + text;
        },
        destroy() {},
      }),
    };
    return true;
  })()`);
  await setExtensionSettings(page, {
    ...PAGE_SETTINGS, translationEngine: 'builtin', autoTranslateEngine: 'builtin', siteRules,
  });
}

async function openWithoutBuiltin(page, context, url, pages) {
  await setExtensionSettings(page, PAGE_SETTINGS);
  await serveHtml(context, pages);
  await page.goto(url);
  await waitForContentReady(page);
}

const sentTexts = (context, page) => evaluateInContentScript(context, page, 'self.__builtinTexts.slice()');

const sentAmong = (context, page, texts) =>
  sentTexts(context, page).then((sent) => sent.filter((text) => texts.includes(text)).length);

const engineSettled = (context, page) =>
  evaluateInContentScript(context, page, 'self.__builtinTexts.length === self.__builtinDone');

const schedulerQuiet = (context, target) => evaluateInContentScript(context, target, `(() => {
  const ctx = window.AI_TRANSLATOR_CONTENT;
  const auto = ctx.autoTranslate.state();
  return !ctx.state.isTranslatingPage && auto.status === 'idle' && auto.queued === 0;
})()`);

const autoSession = (context, target) =>
  evaluateInContentScript(context, target, 'window.AI_TRANSLATOR_CONTENT.autoTranslate.state().sessionVersion');

async function waitForQuiet(context, page, targets) {
  await expect.poll(async () => {
    for (const target of targets) {
      if (!(await schedulerQuiet(context, target))) return false;
    }
    return engineSettled(context, page);
  }, { timeout: 30000 }).toBe(true);
}

async function pollInFlight(context, page, texts) {
  await expect.poll(() => sentAmong(context, page, texts), { timeout: 30000 }).toBe(AUTO_IN_FLIGHT);
  return sentAmong(context, page, texts);
}

async function clickTranslatePage(page) {
  await openFloatBallMenu(page);
  await page.click('.ai-translator-menu-item[data-action="translate-page"]');
}

async function openAlwaysTranslate(page, context, { hold }) {
  await openWithoutBuiltin(page, context, URL_, { [URL_]: PAGE });
  await selectHeldBuiltinAfterLoad(context, page, { hold, siteRules: { [HOST]: 'always' } });
}

async function ledger(context, page, { texts, row, blocks }) {
  const sent = await sentTexts(context, page);
  const rows = [];
  for (let i = 0; i < texts.length; i += 1) {
    const nodes = await blocks(i).locator('.ai-translator-inline-block').count();
    rows.push(`${row(i)}: sent ${sent.filter((text) => text === texts[i]).length}, translations ${nodes}`);
  }
  return rows.join('\n') + '\n';
}

const pageLedger = (context, page) => ledger(context, page, {
  texts: PARAGRAPHS, row: (i) => `p-${i}`, blocks: (i) => page.locator(`#box-${i}`),
});

test('auto translation: an always-translate page sends each paragraph once when nobody clicks', async ({ page, context }) => {
  await openAlwaysTranslate(page, context, { hold: false });
  await expect(page.locator('.ai-translator-inline-block')).toHaveCount(PARAGRAPHS.length, { timeout: 30000 });
  await waitForQuiet(context, page, [page]);
  expect(await pageLedger(context, page)).toMatchSnapshot('load-only.txt');
});

test('auto translation: translate page while an auto round is in flight sends each paragraph once', async ({ page, context }) => {
  await openAlwaysTranslate(page, context, { hold: true });
  const inFlight = await pollInFlight(context, page, PARAGRAPHS);

  await clickTranslatePage(page);
  await expect.poll(() => evaluateInContentScript(context, page, '!!window.AI_TRANSLATOR_CONTENT.state.isTranslatingPage')).toBe(true);
  await evaluateInContentScript(context, page, 'self.__releaseBuiltin()');
  await waitForPageRoundEnd(page);
  await expect(page.locator('.ai-translator-inline-block')).toHaveCount(PARAGRAPHS.length, { timeout: 30000 });
  await waitForQuiet(context, page, [page]);

  expect(`auto requests in flight at the click: ${inFlight}\n` + await pageLedger(context, page))
    .toMatchSnapshot('click-in-flight.txt');
});

test('auto translation: a second translate page while the follow-on round for new paragraphs is in flight sends each new paragraph once', async ({ page, context }) => {
  await openWithoutBuiltin(page, context, URL_, { [URL_]: PAGE });
  await selectHeldBuiltinAfterLoad(context, page, { hold: false });
  await clickTranslatePage(page);
  await waitForPageRoundEnd(page);
  await expect(page.locator('.ai-translator-inline-block')).toHaveCount(PARAGRAPHS.length, { timeout: 30000 });
  await waitForQuiet(context, page, [page]);

  await evaluateInContentScript(context, page, 'self.__hold = true');
  await page.evaluate((later) => {
    for (const [i, text] of later.entries()) {
      const box = document.createElement('div');
      box.id = `later-${i}`;
      box.innerHTML = `<p>${text}</p>`;
      document.body.appendChild(box);
    }
  }, LATER);
  const inFlight = await pollInFlight(context, page, LATER);

  await clickTranslatePage(page);
  await expect.poll(() => evaluateInContentScript(context, page, '!!window.AI_TRANSLATOR_CONTENT.state.isTranslatingPage')).toBe(true);
  await evaluateInContentScript(context, page, 'self.__releaseBuiltin()');
  await expect(page.locator('.ai-translator-inline-block')).toHaveCount(PARAGRAPHS.length + LATER.length, { timeout: 30000 });
  await waitForQuiet(context, page, [page]);

  const rows = await ledger(context, page, {
    texts: LATER, row: (i) => `later-${i}`, blocks: (i) => page.locator(`#later-${i}`),
  });
  expect(`auto requests in flight at the click: ${inFlight}\n` + rows).toMatchSnapshot('second-click.txt');
});

test('auto translation: translate page while the iframe auto round is in flight sends each comment once', async ({ page, context }) => {
  await openWithoutBuiltin(page, context, FRAMED_URL, { [FRAMED_URL]: FRAMED, [EMBED_URL]: EMBED_PAGE });
  const frame = page.frame({ url: EMBED_URL });
  await expect.poll(() => frame.evaluate(() => document.documentElement.getAttribute('data-ai-translator-style'))).toBe('underline');
  await selectHeldBuiltinAfterLoad(context, page, { hold: true, siteRules: { [HOST]: 'always' } });

  const inFlight = await pollInFlight(context, page, COMMENTS);
  const sessionBefore = await autoSession(context, frame);

  await clickTranslatePage(page);
  await expect.poll(() => evaluateInContentScript(context, frame, '!!window.AI_TRANSLATOR_CONTENT.state.isTranslatingPage')).toBe(true);
  expect(await autoSession(context, frame), 'the click does not restart the frame auto session').toBe(sessionBefore);
  await evaluateInContentScript(context, page, 'self.__releaseBuiltin()');
  const embed = page.frameLocator('#embed');
  await expect(embed.locator('.ai-translator-inline-block')).toHaveCount(COMMENTS.length, { timeout: 30000 });
  await waitForQuiet(context, page, [page, frame]);

  const rows = await ledger(context, page, {
    texts: COMMENTS, row: (i) => `c-${i}`, blocks: (i) => embed.locator(`#c-${i}`),
  });
  expect(`frame auto requests in flight at the click: ${inFlight}\n` + rows).toMatchSnapshot('frame.txt');
});
