// 输入框上那颗「译成 X ▾」芯片的旅程（PRD FR-8，写回见 D-352、D-357；单按钮见
// D-1032 §4.1）。
//
// 在一个英文页面上敲中文，框边冒出一颗「译成 English ▾」，点主体，译文直接写回这个
// 框：多行的框在原文后面换一行接上，单行的框整段换掉，Ctrl/Cmd+Z 一步撤回。写完
// 芯片留着（好接着在 ▾ 里调语气），再点同一门语言不再发请求、不追加第二份。▾ 菜单
// 和语气的旅程在 test/e2e/input-tone.spec.js。
//
// 这里的编辑器全是仿制品，不是真的 x.com 或 reddit（页面和仿制编辑器在
// test/e2e/input-chip-fixtures.js）。覆盖的形状只有这些：
// - 原生 textarea / input，含设了 maxlength 的各一个：React 受控组件读的就是它们的
//   原生 value 和 input 事件。
// - Lexical 形状的模型编辑器：只从 beforeinput 读意图、接 paste、自己维护模型和
//   撤销栈、每次改完从模型重画 DOM；同一个放进 open shadow root 再来一遍（reddit
//   的评论框在 shadow DOM 里）；再来一个晚一拍才把 paste 写进模型的。
// - Draft 形状的块编辑器：不看原生 beforeinput，input 时按锚点所在的块从 DOM 反推
//   模型，光标只从 selectionchange 学，接 paste；输入法组合期间不接 paste。
// - 不接管 paste 的 contenteditable（写回退到 execCommand）：普通框，有、无末尾
//   <br> 各一个；paste 时挪走焦点的；paste 不取消却下一拍自己又插一份的；paste 不
//   取消却当场自己插一份的。
// 模型之外的 DOM 改动会被重画抹掉，所以断言读的是模型，不是 DOM。真 Draft、真
// Lexical 不在这里：它们的回归靠 evidence/r33/b/controller-walk 的真站复走。
const { test, expect } = require('./fixtures');
const { setExtensionSettings } = require('./helpers');
const { waitForSettled } = require('./layout-checks');
const { startMockOpenAIServer } = require('./mock-openai-server');
const { PAGE } = require('./input-chip-fixtures');

const ORIGIN = 'https://chip.test';

const CHINESE = '请问下午那班船还有座位吗，我想带两个孩子一起过去。';
const TRANSLATION = `[T] ${CHINESE}`;
const CHIP = '#ai-translator-input-chip';

// 写完之后芯片留在框边、回到可点（§4.1），等过 400ms 防抖那一轮也还是这样；
// 没有第二次请求。
async function expectChipStays(page, chip, sentTexts, sent) {
  await expect(chip).toBeVisible();
  await expect(chip).not.toHaveAttribute('data-busy', /.+/);
  await expect(chip).not.toHaveAttribute('data-state', /.+/);
  await page.waitForTimeout(1500);
  await expect(chip).toBeVisible();
  await expect(chip).not.toHaveAttribute('data-state', /.+/);
  expect(sentTexts).toHaveLength(sent);
}

async function serve(context) {
  await context.route(`${ORIGIN}/**`, (route) => {
    route.fulfill({ status: 200, contentType: 'text/html', body: PAGE });
  });
}

async function openPage(page, context, endpoint, extra = {}) {
  await setExtensionSettings(page, {
    apiEndpoint: endpoint,
    apiKey: 'test-key',
    modelName: 'gpt-4.1-mini',
    // 设置里的目标语言是中文，而芯片说的是「译成 English」：芯片的方向是从
    // **页面语言**算出来的，不是从这一条。
    targetLang: 'zh-CN',
    ...extra,
  });
  await serve(context);
  await page.goto(`${ORIGIN}/thread`);
  await page.waitForSelector('#ai-translator-float-ball');
}

async function typeInto(page, selector, text) {
  await page.click(selector);
  await page.fill(selector, text);
}

const undo = (page) => page.keyboard.press('ControlOrMeta+z');

test('输入框芯片：textarea 点一下，原文后换一行接上译文，一步撤回', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    await typeInto(page, '#reply', CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await expect(chip).toContainText('English');
    // 点击才译：到这一刻为止，一个字都没出过这台机器。
    expect(sentTexts).toEqual([]);

    // 芯片贴在输入框右下角外侧，压不到用户正在写的那一行。
    await waitForSettled(page);
    const boxes = await page.evaluate((sel) => {
      const field = document.querySelector('#reply').getBoundingClientRect();
      const node = document.querySelector(sel).getBoundingClientRect();
      return { field: { right: field.right, bottom: field.bottom }, node: { top: node.top, right: node.right } };
    }, CHIP);
    expect(boxes.node.top).toBeGreaterThanOrEqual(boxes.field.bottom);
    expect(Math.abs(boxes.node.right - boxes.field.right)).toBeLessThan(12);

    await chip.click();

    await expect(page.locator('#reply')).toHaveValue(`${CHINESE}\n${TRANSLATION}`, { timeout: 15000 });
    expect(sentTexts.join('\n')).toContain(CHINESE);
    // 写完芯片留着；再点一下同一门语言：框里已经是它的译文，不发请求、不追加。
    await expectChipStays(page, chip, sentTexts, 1);
    await chip.click();
    await page.waitForTimeout(1500);
    await expect(page.locator('#reply')).toHaveValue(`${CHINESE}\n${TRANSLATION}`);
    expect(sentTexts).toHaveLength(1);

    // 不开对话框、不提交、不按 Enter、焦点还在原来的框里。
    await expect(page.locator('#ai-translator-input-dialog')).toHaveCount(0);
    const quiet = await page.evaluate(() => ({
      submits: window.submits,
      enters: window.enters,
      focused: document.activeElement && document.activeElement.id,
    }));
    expect(quiet).toEqual({ submits: 0, enters: 0, focused: 'reply' });

    await undo(page);
    await expect(page.locator('#reply')).toHaveValue(CHINESE);
    expect(sentTexts).toHaveLength(1);
  } finally {
    await close();
  }
});

test('输入框芯片：单行 input 用译文替换原文，一步撤回', async ({ page, context }) => {
  const { close, endpoint } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    await typeInto(page, '#subject', CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();

    await expect(page.locator('#subject')).toHaveValue(TRANSLATION, { timeout: 15000 });
    await expect(chip).toBeVisible();
    await expect(chip).not.toHaveAttribute('data-state', /.+/);
    expect(await page.evaluate(() => window.submits)).toBe(0);

    await undo(page);
    await expect(page.locator('#subject')).toHaveValue(CHINESE);
  } finally {
    await close();
  }
});

// 模型编辑器读的是它自己那份模型。断言也读模型：DOM 上有字而模型里没有，发出去的
// 帖子里就没有译文。
async function writeIntoModelEditor(page, { selector, handle, sentTexts }) {
  await page.click(selector);
  // 聚焦之后先停一会儿，让 focusin 那一轮判定（400ms 防抖）在空框上跑完；不然字在
  // 防抖窗口里就进了框，芯片是 focusin 叫醒的，beforeinput 那条路就没被测到。这类
  // 编辑器取消 beforeinput，不再有 input 事件，之后能叫醒芯片的只有 beforeinput。
  await page.waitForTimeout(1000);
  await page.keyboard.insertText(CHINESE);
  await expect.poll(() => page.evaluate((name) => window[name].model, handle)).toBe(CHINESE);

  const chip = page.locator(CHIP);
  await expect(chip).toBeVisible({ timeout: 10000 });
  await chip.click();

  await expect.poll(() => page.evaluate((name) => window[name].model, handle), { timeout: 15000 })
    .toBe(`${CHINESE}\n${TRANSLATION}`);
  // 判语言有 400ms 防抖：等过去再看，芯片还是可点的那一颗，没有第二次请求。
  await expectChipStays(page, chip, sentTexts, 1);
  // 模型收到的是一次 paste，不是一段来历不明的 DOM 变化。
  const types = await page.evaluate((name) => window[name].types, handle);
  expect(types[types.length - 1]).toBe('paste');
  // 编辑器按模型重画之后，框里看到的也是这两段。
  await expect(page.locator(selector)).toContainText(TRANSLATION);

  await undo(page);
  await expect.poll(() => page.evaluate((name) => window[name].model, handle)).toBe(CHINESE);
}

test('输入框芯片：Lexical 形状的编辑器，译文进了它的模型', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    await writeIntoModelEditor(page, { selector: '#model-editor', handle: 'lightEditor', sentTexts });
    expect(await page.evaluate(() => ({ submits: window.submits, enters: window.enters })))
      .toEqual({ submits: 0, enters: 0 });
  } finally {
    await close();
  }
});

test('输入框芯片：open shadow root 里的编辑器，芯片出现，译文写进模型', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    await writeIntoModelEditor(page, { selector: '#shadow-host #shadow-editor', handle: 'shadowEditor', sentTexts });
  } finally {
    await close();
  }
});

// x.com 的发帖框就是这个形状。c5d37ea 在这里用 execCommand 插「\n译文」：Chromium
// 把块连同 data-offset-key 复制一份，编辑器按锚点那一块从 DOM 反推，原文被冲掉。
test('输入框芯片：Draft 形状的编辑器，原文还在、译文一份、一步撤回', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();
  const model = () => page.evaluate(() => window.draftEditor.text());

  try {
    await openPage(page, context, endpoint);
    await page.click('#draft-editor');
    await page.waitForTimeout(1000);
    await page.keyboard.insertText(CHINESE);
    await expect.poll(model).toBe(CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    // 光标停在开头：译文仍要接在末尾，而不是插在编辑器以为的光标处。
    await page.keyboard.press('Home');
    await expect.poll(() => page.evaluate(() => window.draftEditor.caret.offset)).toBe(0);
    await chip.click();

    await expect.poll(model, { timeout: 15000 }).toBe(`${CHINESE}\n${TRANSLATION}`);
    expect(await page.evaluate(() => window.draftEditor.pastes)).toBe(1);
    await expect(page.locator('#draft-editor > div')).toHaveCount(2);
    await expectChipStays(page, chip, sentTexts, 1);
    expect(await page.evaluate(() => ({ submits: window.submits, enters: window.enters })))
      .toEqual({ submits: 0, enters: 0 });

    await undo(page);
    await expect.poll(model).toBe(CHINESE);
  } finally {
    await close();
  }
});

// 编辑器接了 paste，却晚一拍才写进模型：写回那一刻核对不过，芯片报错。可字随后就
// 落进来了 —— 用户再点一下，芯片认出这一份已经写了：不再发请求，不再追加。
test('输入框芯片：编辑器晚一拍才写进去，报错；再点一下认出已经写了，不再追加', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();
  const model = () => page.evaluate(() => window.lateEditor.model);

  try {
    await openPage(page, context, endpoint);
    await page.click('#late-editor');
    await page.waitForTimeout(1000);
    await page.keyboard.insertText(CHINESE);
    await expect.poll(model).toBe(CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect(chip).toHaveAttribute('data-state', 'error', { timeout: 15000 });
    await expect.poll(model).toBe(`${CHINESE}\n${TRANSLATION}`);

    await chip.click();
    await expect(chip).toHaveCount(0);
    await page.waitForTimeout(1500);
    await expect(chip).toHaveCount(0);
    expect(await model()).toBe(`${CHINESE}\n${TRANSLATION}`);
    expect(sentTexts).toHaveLength(1);
  } finally {
    await close();
  }
});

// 浏览器会把超出 maxlength 的那一截悄悄截掉。写回在动手之前就量好：装不下就一个字
// 都不碰，芯片报错。
test('输入框芯片：maxlength 装不下，框里的字一个不动，芯片显示出错', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    const chip = page.locator(CHIP);
    // 原文 25 个字装得下；「原文 + 换行 + 译文」55 个装不进 50，译文 29 个装不进 28。
    for (const [selector, max] of [['#short-reply', 50], ['#short-subject', 28]]) {
      await typeInto(page, selector, CHINESE);
      await expect(page.locator(selector)).toHaveAttribute('maxlength', String(max));
      await expect(chip).toBeVisible({ timeout: 10000 });
      await expect(chip).not.toHaveAttribute('data-state', /.+/);
      await chip.click();
      await expect(chip).toHaveAttribute('data-state', 'error', { timeout: 15000 });
      await expect(page.locator(selector)).toHaveValue(CHINESE);
    }
    expect(sentTexts).toHaveLength(2);
  } finally {
    await close();
  }
});

test('输入框芯片：译文回来之前框里的字变了，就不写，芯片回到可点', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer({ delayMs: 4000 });

  try {
    await openPage(page, context, endpoint);
    await typeInto(page, '#reply', CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect(chip).toHaveAttribute('data-busy', 'translate');

    // 焦点从没离开过 textarea（芯片按下去时拦住了 mousedown），接着敲就是接着写。
    await page.keyboard.type('!');
    // 芯片当场回到可点，不用等那份作废的译文回来。
    await expect(chip).not.toHaveAttribute('data-busy', /.+/, { timeout: 2000 });
    await expect(chip).not.toHaveAttribute('data-state', /.+/);
    await expect.poll(() => sentTexts.length, { timeout: 10000 }).toBe(1);
    // 那份迟到的译文回来之后也不许写进去。
    await page.waitForTimeout(5000);
    await expect(page.locator('#reply')).toHaveValue(`${CHINESE}!`);
    await expect(chip).toBeVisible();
    await expect(chip).not.toHaveAttribute('data-state', /.+/);
    await expect(chip).toContainText('English');

    // 焦点换了框：同样不写。
    await chip.click();
    await expect(chip).toHaveAttribute('data-busy', 'translate');
    await page.click('#subject');
    await expect.poll(() => sentTexts.length, { timeout: 10000 }).toBe(2);
    await page.waitForTimeout(5000);
    await expect(page.locator('#reply')).toHaveValue(`${CHINESE}!`);
    await expect(page.locator('#subject')).toHaveValue('');

    // 页面自己的脚本改了框里的字（自动格式化、草稿恢复），不发 input 事件：
    // 芯片没机会提前作废这次请求，译文回来时拿快照一比，照样不写。
    await page.click('#reply');
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect(chip).toHaveAttribute('data-busy', 'translate');
    await page.evaluate(() => { document.querySelector('#reply').value += '?'; });
    await expect.poll(() => sentTexts.length, { timeout: 10000 }).toBe(3);
    await expect(chip).not.toHaveAttribute('data-busy', /.+/, { timeout: 15000 });
    await expect(chip).not.toHaveAttribute('data-state', /.+/);
    await expect(page.locator('#reply')).toHaveValue(`${CHINESE}!?`);
    await expect(chip).toContainText('English');
  } finally {
    await close();
  }
});

test('输入框芯片：翻译失败，框里的字不动，芯片显示出错，再点一下重试', async ({ page, context }) => {
  let refuse = true;
  const { close, endpoint } = await startMockOpenAIServer({ failWhen: () => refuse });

  try {
    await openPage(page, context, endpoint);
    await typeInto(page, '#reply', CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();

    await expect(chip).toHaveAttribute('data-state', 'error', { timeout: 15000 });
    await expect(page.locator('#reply')).toHaveValue(CHINESE);

    refuse = false;
    await chip.click();
    await expect(page.locator('#reply')).toHaveValue(`${CHINESE}\n${TRANSLATION}`, { timeout: 15000 });
    await expect(chip).toBeVisible();
    await expect(chip).not.toHaveAttribute('data-state', /.+/);
  } finally {
    await close();
  }
});

// 出现不再看「输入语言 ≠ 页面语言」（§4.2）：同语言时只想调语气的人也要有入口。
// 目标落到设置里的目标语言（§4.3 第 3 档）；点之前一个字都不发。
test('输入框芯片：写的就是这一页的语言，芯片照样出现，译成设置里的目标语言', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();
  const ENGLISH = 'There are still seats on the afternoon crossing, and children under five travel free.';

  try {
    await openPage(page, context, endpoint);
    await typeInto(page, '#reply', ENGLISH);
    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await expect(chip).toHaveAttribute('data-target-lang', 'zh-CN');
    await page.waitForTimeout(1000);
    expect(sentTexts).toEqual([]);

    await chip.click();
    await expect(page.locator('#reply')).toHaveValue(`${ENGLISH}\n[T] ${ENGLISH}`, { timeout: 15000 });
    expect(sentTexts).toHaveLength(1);
  } finally {
    await close();
  }
});

test('输入框芯片：密码框上不长，开关关掉后哪儿都不长', async ({ page, context }) => {
  const { close, endpoint } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    await typeInto(page, '#secret', CHINESE);
    await page.waitForTimeout(2500);
    await expect(page.locator(CHIP)).toHaveCount(0);

    // 同一段字，换到正经的输入框里就该有芯片 —— 否则上面那条断言证明不了
    // 「密码框被挡住了」，只能证明「这台机器今天判不出中文」。
    await typeInto(page, '#reply', CHINESE);
    await expect(page.locator(CHIP)).toBeVisible({ timeout: 10000 });

    await setExtensionSettings(page, {
      apiEndpoint: endpoint,
      apiKey: 'test-key',
      targetLang: 'zh-CN',
      showInputTranslateChip: false,
    });
    // 关开关的人多半正看着那颗芯片：它得当场消失，而不是等下一次敲键。
    await expect(page.locator(CHIP)).toHaveCount(0, { timeout: 10000 });

    await typeInto(page, '#reply', `${CHINESE}再问一句。`);
    await page.waitForTimeout(2500);
    await expect(page.locator(CHIP)).toHaveCount(0);
  } finally {
    await close();
  }
});

// 框里的字按行读：空行不算，行内空白不算。「原文、译文」必须是两行，不能粘成一行。
const linesOf = (page, selector) => page.evaluate((sel) => document.querySelector(sel).innerText
  .split('\n').map((line) => line.trim()).filter(Boolean), selector);

// 没有任何编辑器脚本的 contenteditable：paste 没人接，写回退到 execCommand。以 <br>
// 结尾的那一个，innerText 已经以换行结尾，可光标还在原文那一行上 —— 不补换行，译文
// 就粘在原文后面（D-361 S3）。
test('输入框芯片：不接 paste 的普通 contenteditable，有无末尾 <br> 都换一行接上，一步撤回', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    const chip = page.locator(CHIP);

    await page.click('#plain-editor');
    await page.waitForTimeout(1000);
    await page.keyboard.insertText(CHINESE);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect.poll(() => linesOf(page, '#plain-editor'), { timeout: 15000 }).toEqual([CHINESE, TRANSLATION]);
    await expect(chip).toBeVisible();
    await undo(page);
    await expect.poll(() => linesOf(page, '#plain-editor')).toEqual([CHINESE]);

    await page.evaluate((text) => {
      document.querySelector('#plain-br-editor').innerHTML = `${text}<br>`;
    }, CHINESE);
    await page.click('#plain-br-editor');
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect.poll(() => linesOf(page, '#plain-br-editor'), { timeout: 15000 }).toEqual([CHINESE, TRANSLATION]);
    await expectChipStays(page, chip, sentTexts, 2);
    await undo(page);
    await expect.poll(() => linesOf(page, '#plain-br-editor')).toEqual([CHINESE]);

    expect(sentTexts).toHaveLength(2);
    await expect(page.locator('#plain-br-editor')).toBeFocused();
  } finally {
    await close();
  }
});

// paste 处理器把焦点挪去了另一个框、又没取消 paste（Quill 1.x 的隐藏剪贴板框）：
// execCommand 写的是焦点所在的地方，退过去就把译文写进了用户没选的框。写前复读
// 发现焦点走了，一个字不写（D-361 S1）。
test('输入框芯片：paste 处理器挪走了焦点，哪个框都不写', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();

  try {
    await openPage(page, context, endpoint);
    await page.click('#thief-editor');
    await page.waitForTimeout(1000);
    await page.keyboard.insertText(CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect.poll(() => sentTexts.length, { timeout: 10000 }).toBe(1);
    await page.waitForTimeout(1500);

    await expect.poll(() => linesOf(page, '#thief-editor')).toEqual([CHINESE]);
    expect(await linesOf(page, '#thief-clipboard')).toEqual([]);
    await expect(page.locator('#thief-clipboard')).toBeFocused();
    // 焦点去了别的框，芯片跟着收起。
    await expect(chip).toHaveCount(0);
  } finally {
    await close();
  }
});

// 页面没取消 paste，写回自己插了一份，页面下一拍又插了一份：核对不过，芯片报错。
// 再点一下 —— 框已经不是写之前的样子了，就当写过了：不发请求、不追加第三份
// （D-361 S2）。
test('输入框芯片：页面下一拍又插了一份，报错；重试不发请求、不再追加', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();
  const text = () => page.evaluate(() => document.querySelector('#async-editor').innerText);

  try {
    await openPage(page, context, endpoint);
    await page.click('#async-editor');
    await page.waitForTimeout(1000);
    await page.keyboard.insertText(CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect(chip).toHaveAttribute('data-state', 'error', { timeout: 15000 });
    const after = await text();
    expect(after.split(TRANSLATION).length - 1).toBe(2);

    await chip.click();
    await expect(chip).toHaveCount(0);
    await page.waitForTimeout(1500);
    await expect(chip).toHaveCount(0);
    expect(await text()).toBe(after);
    expect(sentTexts).toHaveLength(1);
  } finally {
    await close();
  }
});

// 页面没取消 paste，却当场自己插了一份：退到 execCommand 之前的复读发现框变了，
// 不再插第二份，芯片报错。再点一下 —— 框已经不是写之前的样子了，就当写过了：不发
// 请求、不追加（D-361 S1 + S2）。
test('输入框芯片：页面没取消 paste 却当场插了一份，不补第二份；重试不发请求', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();
  const text = () => page.evaluate(() => document.querySelector('#sync-editor').innerText);

  try {
    await openPage(page, context, endpoint);
    await page.click('#sync-editor');
    await page.waitForTimeout(1000);
    await page.keyboard.insertText(CHINESE);

    const chip = page.locator(CHIP);
    await expect(chip).toBeVisible({ timeout: 10000 });
    await chip.click();
    await expect(chip).toHaveAttribute('data-state', 'error', { timeout: 15000 });
    const after = await text();
    expect(after.split(TRANSLATION).length - 1).toBe(1);

    await chip.click();
    await expect(chip).toHaveCount(0);
    await page.waitForTimeout(1500);
    await expect(chip).toHaveCount(0);
    expect(await text()).toBe(after);
    expect(sentTexts).toHaveLength(1);
  } finally {
    await close();
  }
});

// 拼音候选框开着的时候（Draft 在组合模式里，不接 paste），芯片不出来；已经挂着的
// 芯片被点了，不发请求、不写；组合刚结束、Draft 还没把字读回模型的那一小段也一样。
// 组合结束一会儿之后，一切照常（D-361 S4）。输入法事件由 CDP 的 Input.imeSetComposition
// 和 Input.insertText 造：compositionstart/update、带 isComposing 的 beforeinput/input、
// 提交时的 compositionend，都是浏览器自己发的。
test('输入框芯片：Draft 形状的编辑器里用输入法，组合期间不挂、不写，结束后照常', async ({ page, context }) => {
  const { close, endpoint, sentTexts } = await startMockOpenAIServer();
  const cdp = await context.newCDPSession(page);
  const compose = (text) => cdp.send('Input.imeSetComposition', {
    text, selectionStart: text.length, selectionEnd: text.length,
  });
  const commit = (text) => cdp.send('Input.insertText', { text });
  const model = () => page.evaluate(() => window.draftEditor.text());
  const composing = () => page.evaluate(() => window.draftEditor.composing);

  try {
    await openPage(page, context, endpoint);
    const chip = page.locator(CHIP);
    await page.click('#draft-editor');
    await page.waitForTimeout(1000);

    await compose(CHINESE);
    expect(await composing()).toBe(true);
    await page.waitForTimeout(1500);
    await expect(chip).toHaveCount(0);

    await commit(CHINESE);
    await expect.poll(model).toBe(CHINESE);
    await expect(chip).toBeVisible({ timeout: 10000 });

    // 芯片挂着，用户接着用输入法敲下一个字，候选框还开着就点了芯片。
    const more = `${CHINESE}再`;
    await compose('再');
    expect(await composing()).toBe(true);
    await chip.click();
    await page.waitForTimeout(1000);
    expect(sentTexts).toEqual([]);
    expect(await page.evaluate(() => window.draftEditor.pastes)).toBe(0);
    await expect(chip).not.toHaveAttribute('data-state', /.+/);

    await commit('再');
    await expect.poll(model).toBe(more);
    await expect.poll(composing).toBe(false);
    await expect(chip).toBeVisible({ timeout: 10000 });

    // 组合刚结束的那一拍里点芯片：Draft 还没读回模型、不接 paste，照样不写。
    await page.evaluate((sel) => {
      document.querySelector('#draft-editor').dispatchEvent(
        new CompositionEvent('compositionend', { bubbles: true, composed: true, data: '' }));
      document.querySelector(sel).click();
    }, CHIP);
    await page.waitForTimeout(1000);
    expect(sentTexts).toEqual([]);
    await expect(chip).not.toHaveAttribute('data-state', /.+/);

    await chip.click();
    await expect.poll(model, { timeout: 15000 }).toBe(`${more}\n[T] ${more}`);
    expect(await page.evaluate(() => window.draftEditor.pastes)).toBe(1);
    expect(sentTexts).toHaveLength(1);
    await undo(page);
    await expect.poll(model).toBe(more);
  } finally {
    await close();
  }
});
