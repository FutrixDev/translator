import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { productSourceFiles, repoSource } from './helpers/sources.mjs';

const require = createRequire(import.meta.url);
const { getMessage, getUILanguage } = require('../../i18n/messages.js');

function loadBootstrap(uiLanguage) {
  const ctx = {};
  const sandbox = {
    console,
    getMessage,
    getUILanguage,
    FrameEligibility: { shouldActivate: () => true },
    DefaultSettings: { contentDefaults: () => ({ uiLanguage }) },
    AccountGate: { hasAccount: async () => false },
    document: { documentElement: { setAttribute() {} } },
    chrome: {
      runtime: { sendMessage() {} },
      storage: { sync: { get: async () => ({}) }, onChanged: { addListener() {} } },
    },
    AI_TRANSLATOR_CONTENT: ctx,
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(repoSource('content/content-bootstrap.js'), sandbox, { filename: 'content/content-bootstrap.js' });
  return ctx;
}

test('one untranslated block reads as singular in English', () => {
  assert.equal(loadBootstrap('en').untranslatedCountText(1), '1 block is still untranslated');
});

test('several untranslated blocks read as plural in English', () => {
  const ctx = loadBootstrap('en');
  assert.equal(ctx.untranslatedCountText(3), '3 blocks are still untranslated');
  assert.equal(ctx.untranslatedCountText(0), '0 blocks are still untranslated');
});

test('one untranslated block takes the singular form in Russian too', () => {
  assert.equal(loadBootstrap('ru').untranslatedCountText(1), 'Ещё 1 фрагмент без перевода');
});

test('the untranslated-count wording is picked in one place for the notice and the auto status line', () => {
  const uses = productSourceFiles()
    .filter((rel) => !rel.startsWith('i18n/lang/'))
    .flatMap((rel) => (repoSource(rel).match(/autoStatePartial\w*/g) || []).map((key) => `${rel}: ${key}`));
  assert.deepEqual(uses, [
    'content/content-bootstrap.js: autoStatePartialOne',
    'content/content-bootstrap.js: autoStatePartial',
  ]);
  assert.match(repoSource('content/content-page-translation.js'), /ctx\.untranslatedCountText\(failed\)/);
  assert.match(repoSource('content/content-auto-status.js'), /ctx\.untranslatedCountText\(snap\.gaveUp\)/);
});
