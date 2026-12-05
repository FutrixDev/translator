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
  const ctx = {
    ...docOrderFeeder(),
    frameRole: 'top',
    state: { isTranslatingPage: false, translationsVisible: true },
    settings: { autoTranslate: true, siteRules: {}, autoAiDailyBudget: 0 },
    t: (key) => key,
    customRules: { isCatchingUp: () => catchingUp, onChange() {} },
    aiProfiles: { subscribe: () => () => {} },
    failedBlocks: { isMarked: () => false, mark() {} },
    onLanguagePackReady() {},
    readSourceText: (el) => el.text,
    watchAddedElements: () => () => {},
    builtinTranslator: {
      effectiveEngine: () => new Promise((resolve) => engineAsks.push(() => resolve('builtin'))),
    },
    filterBlocksByLanguage: async (blocks) => blocks,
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
    ...SCHEDULER_PRELUDE, 'content/content-auto-translate.js']) {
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
  return { auto, ctx, timers, passes, engineAsks, offer, fire, answerEngine, setCatchingUp };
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
