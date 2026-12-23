import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { SCHEDULER_PRELUDE, docOrderFeeder } from './helpers/scheduler-stubs.mjs';
import { repoSource } from './helpers/sources.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await tick();
};

function element(name) {
  return { name, text: `${name} text long enough to translate`, isConnected: true };
}

function load() {
  const timers = [];
  const passes = [];
  const engineAsks = [];
  let catchingUp = false;
  const rulesWait = { ready: Promise.resolve(), caughtUp: Promise.resolve() };
  const collects = [];
  const ctx = {
    ...docOrderFeeder(),
    frameRole: 'top',
    state: { isTranslatingPage: false, translationsVisible: true },
    settings: { autoTranslate: true, siteRules: {}, autoAiDailyBudget: 0 },
    t: (key) => key,
    customRules: {
      isCatchingUp: () => catchingUp,
      onChange() {},
      whenReady: () => rulesWait.ready,
      whenCaughtUp: () => rulesWait.caughtUp,
      afterRound() {},
    },
    aiProfiles: { subscribe: () => () => {} },
    failedBlocks: { isMarked: () => false, mark() {} },
    onLanguagePackReady() {},
    readSourceText: (el) => el.text,
    watchAddedElements: () => () => {},
    builtinTranslator: {
      effectiveEngine: () => new Promise((resolve) => engineAsks.push(() => resolve('builtin'))),
    },
    filterBlocksByLanguage: async (blocks) => blocks,
    isExtensionContextAvailable: () => true,
    revealHiddenTranslations() {},
    closePageBar() {},
    armProgressRing() {},
    paintProgressRing() {},
    nudgeFloatBall() {},
    showPageNotice() {},
    showTranslationComplete() {},
    showTranslationError() {},
    untranslatedCountText: (n) => `${n}`,
    frames: { onManualTranslate() {}, onManualTranslateEnd() {}, hasSizedChildren: () => false },
    beginScopeRound() {},
    getManagedSkipCount: () => 0,
    collectPageBlocks: () => {
      collects.push({ queued: ctx.autoTranslate.state().queued });
      return [{ element: element('page'), text: element('page').text }];
    },
    runTranslationPass: (blocks, options) => new Promise((resolve) => {
      passes.push({ texts: [...blocks].map((block) => block.text), options, resolve });
    }),
  };
  const sandbox = {
    console,
    queueMicrotask,
    URL,
    location: { href: 'https://harbour.example/notes', hostname: 'harbour.example', pathname: '/notes' },
    addEventListener() {},
    removeEventListener() {},
    document: { body: {}, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout() {},
    requestAnimationFrame() {},
    SiteRules: { decide: () => ({ verdict: 'auto', reason: 'USER_ALWAYS', refused: false }) },
    AutoStats: { add() {}, read: async () => ({}), budgetExceeded: () => false },
    AI_TRANSLATOR_CONTENT: ctx,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const rel of ['shared/spa-navigation.js', 'shared/block-identity.js', 'shared/session-guard.js',
    ...SCHEDULER_PRELUDE, 'content/content-auto-translate.js', 'content/content-page-translation.js']) {
    vm.runInContext(repoSource(rel), sandbox, { filename: rel });
  }
  let onCandidates = null;
  ctx.setupAutoDiscovery = (options) => {
    onCandidates = options.onCandidates;
    return { rescan() {}, stop() {}, suspend() {}, resume() {} };
  };
  const auto = ctx.setupAutoTranslate();
  const offer = (el) => onCandidates([{ element: el, text: el.text }]);
  const fire = async () => {
    const { fn } = timers.shift();
    fn();
    await settle();
  };
  const answerEngine = async () => {
    for (const answer of engineAsks.splice(0)) answer();
    await settle();
  };
  const setCatchingUp = (value) => {
    catchingUp = value;
  };
  const holdRules = (wait) => {
    let release;
    rulesWait[wait] = new Promise((resolve) => { release = resolve; });
    return async () => {
      release();
      await settle();
    };
  };
  return { auto, ctx, timers, passes, engineAsks, collects, offer, fire, answerEngine, setCatchingUp, holdRules };
}

const MANUAL_RETRY_MS = 500;

const manualStarts = {
  'a translate-page click': (s, on) => {
    s.ctx.state.isTranslatingPage = on;
  },
  'a site-rule catch-up round': (s, on) => {
    s.setCatchingUp(on);
  },
};

for (const [what, flip] of Object.entries(manualStarts)) {
  test(`${what} that starts while the auto round awaits the cost gate makes that round yield before it takes a batch`, async () => {
    const s = load();
    const quay = element('quay');
    s.offer(quay);
    await s.fire();
    assert.equal(s.engineAsks.length, 1, 'the auto round is waiting on the cost gate');

    flip(s, true);
    await s.answerEngine();

    assert.equal(s.passes.length, 0, 'the auto round sent nothing while the manual pass owns the page');
    assert.deepEqual(s.timers.map((t) => t.ms), [MANUAL_RETRY_MS], 'the auto round asks again after the manual retry delay');
    assert.equal(s.auto.state().queued, 1, 'the block is still queued, not taken into a batch');

    flip(s, false);
    await s.fire();
    await s.answerEngine();

    assert.equal(s.passes.length, 1, 'the next try after the manual pass sends the block');
    assert.deepEqual(s.passes[0].texts, [quay.text]);
  });
}

test('whenRoundSettled resolves at once when no auto round is running', async () => {
  const s = load();
  let settled = false;
  s.auto.whenRoundSettled().then(() => {
    settled = true;
  });
  await settle();
  assert.equal(settled, true);
});

test('whenRoundSettled waits for the running auto round to finish', async () => {
  const s = load();
  s.offer(element('pier'));
  await s.fire();
  await s.answerEngine();
  assert.equal(s.passes.length, 1, 'the auto round is running');

  let settled = false;
  s.auto.whenRoundSettled().then(() => {
    settled = true;
  });
  await settle();
  assert.equal(settled, false, 'still pending while the pass is in flight');

  s.passes[0].resolve(null);
  await settle();
  assert.equal(settled, true, 'resolved once the round finished');
  assert.equal(s.auto.state().status, 'idle');
});

const ruleWaits = {
  'a rule catch-up': { wait: 'caughtUp', catchingUp: true },
  "this page's rules": { wait: 'ready', catchingUp: false },
};

for (const [what, { wait, catchingUp }] of Object.entries(ruleWaits)) {
  test(`a block queued while the page pass waits on ${what} is still queued when the pass collects`, async () => {
    const s = load();
    const release = s.holdRules(wait);
    s.setCatchingUp(catchingUp);
    s.ctx.translatePage();
    await settle();
    assert.equal(s.collects.length, 0, 'the page pass is waiting on the rules');

    s.offer(element('late'));
    await settle();
    assert.equal(s.auto.state().queued, 1, 'the late block is queued');

    s.setCatchingUp(false);
    await release();
    assert.deepEqual(s.collects, [{ queued: 1 }], 'the late block was still queued when the page pass collected');
  });

  test(`no auto round asks the cost gate or takes a batch while the page pass waits on ${what}`, async () => {
    const s = load();
    const release = s.holdRules(wait);
    s.setCatchingUp(catchingUp);
    s.ctx.translatePage();
    await settle();
    assert.equal(s.ctx.state.isTranslatingPage, true, 'the page pass owns the page from the click');

    s.offer(element('late'));
    await settle();
    for (let i = 0; i < 3; i += 1) {
      assert.ok(s.timers.length > 0, 'the auto round keeps a retry scheduled');
      await s.fire();
      assert.equal(s.engineAsks.length, 0, 'no auto round reached the cost gate');
      assert.equal(s.passes.length, 0, 'no auto round sent a batch');
      assert.equal(s.auto.state().queued, 1, 'the block stays queued');
    }
    assert.deepEqual(s.timers.map((t) => t.ms), [MANUAL_RETRY_MS], 'each try yields to the manual retry delay');

    s.setCatchingUp(false);
    await release();
    assert.equal(s.collects.length, 1, 'the page pass collected once the rules were through');
  });
}
