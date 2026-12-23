// 整页覆盖（pageScopeOverride）跟着顶层的指令走，设和清都跟：
// content/frames/child.js 的 applyDirective 精确镜像顶层——值变了才写、才让正文
// 范围的缓存作废；同值不动。
//
// 指令从生产监听进来（frames.setup() 挂上的 chrome.runtime.onMessage），不直接调
// 内部函数：FRAME_DIRECTIVE 这条消息就是顶层清掉覆盖后子 frame 唯一能听到的东西。
//
// Run with: npm run test:unit
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 子 frame 的判定（shelf.js 的 decideForFrame）先拿自己的主机问一次真的站点规则。
await import('../../shared/lang-tags.js');
await import('../../shared/site-rules-builtin.js');
await import('../../shared/storage-writer.js');
await import('../../shared/site-rules.js');
const { SiteRules } = globalThis;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

// sized: false 起在 0×0（懒加载、折叠面板）—— setup() 那一刻就挂上尺寸闸的 resize 监听。
function loadChildFrame({ sized = true } = {}) {
  const listeners = [];
  // 子 frame 往 window 上挂的监听（resize / pagehide / pageshow），按事件名收着。
  const windowListeners = {};
  const calls = { invalidatePageScope: 0, restart: 0, inherited: [], round: [], generations: [] };
  // 本 frame 自己的补翻轮：测试用 catchUp.hold() 举起、catchUp.end() 放下。
  const catchUp = { done: Promise.resolve(), end: null };
  catchUp.hold = () => {
    catchUp.done = new Promise((resolve) => { catchUp.end = resolve; });
  };
  const autoRound = { done: Promise.resolve(), end: null };
  autoRound.hold = () => {
    autoRound.done = new Promise((resolve) => { autoRound.end = resolve; });
  };
  // 夹具：content-bootstrap.js 建好的 ctx 里，child.js 用得到的那几样，逐个写成桩。
  const ctx = {
    frameRole: 'child',
    state: { translationsVisible: true, pageScopeOverride: null, isTranslatingPage: false },
    settings: { siteRules: {}, autoTranslate: true },
    STATUS_AUTO: { RUNNING: 'running' },
    isExtensionContextInvalidated: () => false,
    isExtensionContextAvailable: () => true,
    invalidatePageScope: () => { calls.invalidatePageScope += 1; },
    setTranslationsVisible: (visible) => { ctx.state.translationsVisible = visible; },
    autoTranslate: {
      restart: () => { calls.restart += 1; },
      onStateChange() {},
      whenRoundSettled: () => autoRound.done,
    },
    // content/page/custom-rule.js 的 ctx.customRules：子 frame 用 inherit（P1-B），
    // 手动轮用 whenCaughtUp / afterRound（B1 修复回合 1，F3 / F7）。
    customRules: {
      inherit: (engine) => { calls.inherited.push(engine); },
      whenReady: () => Promise.resolve(),
      whenCaughtUp: () => catchUp.done,
      afterRound: () => calls.round.push(`afterRound:${ctx.state.isTranslatingPage}`),
    },
    // 缓存层那个文件的 ctx.translationProfile：子 frame 跟顶层指令里的代数（P1-C §3.8）。
    translationProfile: { inherit: (generation) => { calls.generations.push(generation); } },
    // 手动轮收块、送翻那几样。
    beginScopeRound: () => calls.round.push('begin'),
    collectPageBlocks: () => {
      calls.round.push('collect');
      return ['block'];
    },
    filterBlocksByLanguage: async (blocks) => blocks,
    runTranslationPass: async (blocks) => {
      calls.round.push(`pass:${blocks.length}`);
      return null;
    },
    // 手动轮收尾向顶层报数。
    hasPageTranslations: () => false,
    t: (key) => key,
  };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    innerWidth: sized ? 640 : 0,
    innerHeight: sized ? 220 : 0,
    addEventListener: (type, fn) => { windowListeners[type] = fn; },
    removeEventListener: (type, fn) => {
      if (windowListeners[type] === fn) delete windowListeners[type];
    },
    location: { hostname: 'embed.example.com', pathname: '/widget' },
    SiteRules,
    AI_TRANSLATOR_CONTENT: ctx,
    chrome: {
      runtime: {
        // 中继回 null = 顶层还没登记这个 frame；这里只关心 FRAME_DIRECTIVE。
        sendMessage: async () => null,
        onMessage: { addListener: (fn) => listeners.push(fn) },
      },
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['content/content-page-translation.js', 'content/frames/shelf.js', 'content/frames/child.js']) {
    vm.runInContext(read(rel), sandbox, { filename: rel });
  }
  ctx.frames.setup();
  assert.equal(listeners.length, 1, 'child.js registers exactly one message listener');
  const send = (fields) => {
    const reply = listeners[0]({
      type: 'FRAME_DIRECTIVE',
      directive: { translate: false, manualEpoch: 0, visible: true, generation: 0, ...fields },
    });
    assert.equal(reply, undefined, 'FRAME_DIRECTIVE is fire-and-forget');
  };
  let epoch = 0;
  const directive = (scopeOverride) => send({ epoch: ++epoch, scopeOverride });
  // 把 frame 撑开到够大，再像浏览器那样派一次 resize。
  const resizeTo = (width, height) => {
    sandbox.innerWidth = width;
    sandbox.innerHeight = height;
    if (windowListeners.resize) windowListeners.resize();
  };
  return { ctx, calls, catchUp, autoRound, directive, send, nextEpoch: () => ++epoch, resizeTo, windowListeners };
}

test('the child mirrors the top frame scope override: set, same value, clear', () => {
  const { ctx, calls, directive } = loadChildFrame();

  directive(null);
  assert.equal(ctx.state.pageScopeOverride, null);
  assert.equal(calls.invalidatePageScope, 0, 'nothing changed, nothing to invalidate');

  // 设：顶层点了「翻译整个页面」。
  directive('page');
  assert.equal(ctx.state.pageScopeOverride, 'page');
  assert.equal(calls.invalidatePageScope, 1);

  // 同值：下一条指令（比如显隐变了）照旧带着 'page'，不再作废缓存。
  directive('page');
  assert.equal(ctx.state.pageScopeOverride, 'page');
  assert.equal(calls.invalidatePageScope, 1, 'the same override invalidated the scope again');

  // 清：顶层不再覆盖。旧代码只在真值时写，这一步子 frame 会一直停在 'page'。
  directive(null);
  assert.equal(ctx.state.pageScopeOverride, null, 'the child kept an override the top had cleared');
  assert.equal(calls.invalidatePageScope, 2);

  // 缺字段与 null 同义：不是变化。
  directive(undefined);
  assert.equal(ctx.state.pageScopeOverride, null);
  assert.equal(calls.invalidatePageScope, 2);
});

test('a stale directive (epoch not newer) changes nothing', () => {
  const { ctx, calls, send } = loadChildFrame();
  send({ epoch: 5, scopeOverride: 'page' });
  send({ epoch: 3, scopeOverride: null });
  assert.equal(ctx.state.pageScopeOverride, 'page');
  assert.equal(calls.invalidatePageScope, 1);
});

// P1-B §3.8：子 frame 的引擎听顶层那一条站点规则，不听自己的（嵌入的 frame 属于
// 另一个主机，它自己那条规则里的 engine 不算）。指令带 engineOverride，缺字段与
// null 同义；过期指令不动它。
test('the child inherits the top frame engine override from the directive', () => {
  const { calls, send, nextEpoch } = loadChildFrame();
  send({ epoch: nextEpoch(), engineOverride: 'ai' });
  send({ epoch: nextEpoch(), engineOverride: null });
  send({ epoch: nextEpoch() });
  assert.deepEqual(calls.inherited, ['ai', null, null]);
  send({ epoch: 1, engineOverride: 'builtin' });
  assert.deepEqual(calls.inherited, ['ai', null, null], 'a stale directive reached the engine');
});

// 子 frame 补翻期间收到手动指令（F3）：手动轮等本 frame 的补翻轮收完再收块，
// 不因「正在补翻」丢掉这一下；收尾先清旗标、再调 afterRound（F7）。
test('the child inherits the top frame generation from each newer directive, never from a stale one', () => {
  const { calls, send } = loadChildFrame();
  send({ epoch: 1, generation: 0 });
  send({ epoch: 2, generation: 3 });
  send({ epoch: 2, generation: 9 });
  assert.deepEqual(calls.generations, [0, 3], 'a stale directive must not move the hover and caption cache keys');
});

test('a manual directive during the child frame catch-up round runs after it, not lost', async () => {
  const { ctx, calls, catchUp, send, nextEpoch } = loadChildFrame();
  send({ epoch: nextEpoch(), manualEpoch: 0 });
  catchUp.hold();
  send({ epoch: nextEpoch(), manualEpoch: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.isTranslatingPage, true, 'the manual round has started');
  assert.deepEqual(calls.round, [], 'it collected while the catch-up round ran');

  catchUp.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.round, ['begin', 'collect', 'pass:1', 'afterRound:false']);
  assert.equal(ctx.state.isTranslatingPage, false);
  assert.equal(ctx.state.pageHasBeenTranslated, true);
});

test('a manual directive while the child auto round runs collects only after that round settles', async () => {
  const { ctx, calls, autoRound, send, nextEpoch } = loadChildFrame();
  send({ epoch: nextEpoch(), manualEpoch: 0 });
  const restarts = calls.restart;
  autoRound.hold();
  send({ epoch: nextEpoch(), manualEpoch: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.isTranslatingPage, true, 'the manual round has started');
  assert.equal(calls.restart, restarts, 'a manual directive alone does not restart the child auto session');
  assert.deepEqual(calls.round, [], 'it collected while the auto round ran');

  autoRound.end();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.round, ['begin', 'collect', 'pass:1', 'afterRound:false']);
  assert.equal(ctx.state.isTranslatingPage, false);
});

// 子 frame 的划词卡片「加入术语表」印的是顶层的主机（D-382）：它只从指令里来，
// 没拿到指令之前是空串（卡片只给「所有网站」），从不拿本帧自己的主机顶替。
test('the child answers the top host from the directive, and nothing before one arrives', () => {
  const { ctx, send, nextEpoch } = loadChildFrame();
  assert.equal(ctx.frames.topHost(), '', 'no directive yet: no host, and never this frame\'s own');
  send({ epoch: nextEpoch(), host: 'news.example.com' });
  assert.equal(ctx.frames.topHost(), 'news.example.com');
  // 旧指令（epoch 不更大）不改它。
  send({ epoch: 1, host: 'stale.example.com' });
  assert.equal(ctx.frames.topHost(), 'news.example.com');
  send({ epoch: nextEpoch(), host: '' });
  assert.equal(ctx.frames.topHost(), '');
});

// 子 frame 的装回跟顶层的 recallOn() 走，不跟 translate 走：content-auto-translate.js
// 的 siteAuto() 问的是 resolve({ explicit: false })，在子 frame 里就是这里的
// frameDecision({ explicit: false })。translate 在手动点的「翻译整页」上也是真，
// 拿它判装回，手动翻过、站点没开自动的页面上 iframe 一重建就从记忆装回了。
test('the child decision reads translate by default and the top recall under explicit:false', () => {
  const { ctx, send, nextEpoch } = loadChildFrame();
  const verdict = (options) => ctx.frameDecision(options).verdict;
  assert.equal(verdict(), 'off', 'no directive yet: nothing');
  assert.equal(verdict({ explicit: false }), 'off', 'no directive yet: no recall either');

  // 手动翻过、站点没开自动：在翻，但不装回。
  send({ epoch: nextEpoch(), translate: true, recall: false });
  assert.equal(verdict(), 'auto');
  assert.equal(verdict({ explicit: true }), 'auto');
  assert.equal(verdict({ explicit: false }), 'off', 'a page translated by hand must not recall in its frames');

  // 站点自动翻：两样都是真。
  send({ epoch: nextEpoch(), translate: true, recall: true });
  assert.equal(verdict(), 'auto');
  assert.equal(verdict({ explicit: false }), 'auto');

  // 自动站点停在预算上：此刻不翻，装回照挂。
  send({ epoch: nextEpoch(), translate: false, recall: true });
  assert.equal(verdict(), 'off');
  assert.equal(verdict({ explicit: false }), 'auto');

  // 顶层暂停：都不。
  send({ epoch: nextEpoch(), translate: false, recall: false });
  assert.equal(verdict(), 'off');
  assert.equal(verdict({ explicit: false }), 'off');
});

test('the child own refusal still wins over the top recall', () => {
  const { ctx, send, nextEpoch } = loadChildFrame();
  ctx.settings.siteRules = { 'embed.example.com': 'never' };
  send({ epoch: nextEpoch(), translate: true, recall: true });
  const decision = ctx.frameDecision({ explicit: false });
  assert.equal(decision.verdict, 'off');
  assert.equal(decision.refused, true);
});

test('a change of recall alone restarts the child, so its recall is synced on the spot', () => {
  const { calls, send, nextEpoch } = loadChildFrame();
  send({ epoch: nextEpoch(), translate: true, recall: false });
  assert.equal(calls.restart, 1, 'the first directive starts the child');
  // 手动翻完的页面上用户打开「总是翻译这个站点」：translate 没变，recall 变了。
  send({ epoch: nextEpoch(), translate: true, recall: true });
  assert.equal(calls.restart, 2, 'a recall-only change left the child recall as it was');
  // 两样都没变（别的字段变了）：不重开。
  send({ epoch: nextEpoch(), translate: true, recall: true, visible: true, generation: 4 });
  assert.equal(calls.restart, 2);
});

// 装回也过尺寸闸：frame 还是 0×0 时顶层停在预算上（translate 假、recall 真），之后
// 撑开了，子 frame 得当场重开一轮把装回挂上。只看 translate 的话，这个 frame 要等到
// 下一条改了 translate 的指令才会装回。
test('a frame that grows to size while the top only recalls restarts and hooks recall', () => {
  const { calls, send, nextEpoch, resizeTo, windowListeners } = loadChildFrame({ sized: false });
  assert.equal(typeof windowListeners.resize, 'function', 'an unsized frame watches its size');
  send({ epoch: nextEpoch(), translate: false, recall: true });
  const before = calls.restart;
  resizeTo(640, 220);
  assert.equal(calls.restart, before + 1, 'a frame that grew while the top only recalls never hooked recall');
  assert.equal(windowListeners.resize, undefined, 'the size watch is dropped once the frame is sized');
});
