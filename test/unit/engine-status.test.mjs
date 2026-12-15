// The popup's footer used to read `!settings.apiKey` and tell every default
// user "API Not Configured" — an error about a thing the default engine does
// not use. Readiness is a property of the engine in the tab in front of you,
// and shared/engine-status.js is where that judgement lives.
//
// Two rules this suite exists to hold:
//   1. not knowing is not the same as knowing something is wrong
//   2. falling back to the user's own API spends their money, so it is opt-in
//      and it is never silent
//
// Run with: npm run test:unit
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { engineSource, familyPaths } from './helpers/sources.mjs';

const repoFile = (rel) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), 'utf8');

// Whether the AI engine is ready is no longer engine-status.js's own judgement:
// the page (probe.aiReady) or the service worker answers it from the selected
// AI profile, whose keyMissing is APICompat.isApiKeyMissing (P1-D §3.5). The
// profile chain is loaded so the local-model rule is checked where it now lives.
await import('../../shared/lang-tags.js');
await import('../../shared/site-rules-builtin.js');
await import('../../shared/storage-writer.js');
await import('../../shared/site-rules.js');
await import('../../shared/sync-collection.js');
await import('../../shared/api-compat.js');
await import('../../shared/ai-profiles.js');
await import('../../shared/engines.js');
await import('../../shared/engine-status.js');
await import('../../shared/account-gate.js');
await import('../../shared/default-settings.js');
await import('../../i18n/messages.js');
const ES = globalThis.EngineStatus;
const { getMessage, UI_LANGUAGES } = globalThis;

// ----------------------------------------------------- why it is not here

test('the version is asked first, because it is the only fact that stands alone', () => {
  // Translator is [SecureContext], so on an http:// page it is absent whatever
  // the browser version — its absence alone cannot tell the two apart.
  const reason = (env) => ES.builtinUnsupportedReason(env);

  assert.equal(reason({ secureContext: true, hasTranslator: true, chromeMajor: 140 }), '');

  // Chrome 116–137: the extension runs, the Translator does not exist yet.
  assert.equal(reason({ secureContext: true, hasTranslator: false, chromeMajor: 137 }), 'oldBrowser');
  // Same browser over http — still the version that is wrong, and we can say so.
  assert.equal(reason({ secureContext: false, hasTranslator: false, chromeMajor: 137 }), 'oldBrowser');

  // New enough, but this page is not a secure context.
  assert.equal(reason({ secureContext: false, hasTranslator: false, chromeMajor: 140 }), 'insecureContext');
  // Version unknown (an http:// page has no navigator.userAgentData, and the
  // UA string may not name Chrome at all) — the scheme is what we can see.
  assert.equal(reason({ secureContext: false, hasTranslator: false, chromeMajor: 0 }), 'insecureContext');

  // Secure, recent, and still no API: another Chromium build, or a channel
  // where the feature is off. We do not invent a reason for it.
  assert.equal(reason({ secureContext: true, hasTranslator: false, chromeMajor: 0 }), 'noApi');
  assert.equal(reason({ secureContext: true, hasTranslator: false, chromeMajor: 140 }), 'noApi');
});

test('the cutoff is the Chrome release the Translator API shipped in', () => {
  assert.equal(ES.BUILTIN_MIN_CHROME, 138);
  // And manifest.json deliberately does not follow it: everything else works
  // on 130 (the offline dictionary's chrome.storage.local.getKeys()), so a
  // user with their own API key still has a working extension. The status
  // line is what keeps that honest.
  const manifest = JSON.parse(repoFile('manifest.json'));
  assert.equal(manifest.minimum_chrome_version, '130');
});

// ------------------------------------------------------ the one status line

const probe = (over = {}) => Object.assign({
  engine: 'builtin', supported: true, reason: '', availability: 'available', lastFallback: null
}, over);

test('only the AI engine is judged by the API key', () => {
  // The AI profile's readiness (aiReady()'s answer) decides, not the settings:
  // the old global key in `settings` is never read.
  assert.deepEqual(
    ES.describeEngineStatus({ translationEngine: 'ai', apiKey: 'sk-x' }, ES.UNKNOWN_PROBE, false),
    { key: 'apiNotConfigured', detailKey: '', ok: false });
  assert.deepEqual(
    ES.describeEngineStatus({ translationEngine: 'ai', apiKey: '' }, ES.UNKNOWN_PROBE, true),
    { key: 'ready', detailKey: '', ok: true });
  // The AI branch without an answer is a caller bug, not "not configured".
  assert.throws(() => ES.describeEngineStatus({ translationEngine: 'ai' }, ES.UNKNOWN_PROBE), TypeError);

  // A local model server needs no key: the Ollama / LM Studio presets, or any
  // loopback / LAN endpoint. The rule is APICompat's, and it reaches the popup
  // through the profile's keyMissing (the page's mirror and the worker's
  // AI_PROFILES_READY both read it), not a second copy here.
  const keyMissing = (fields) => globalThis.AIProfiles.publicView(
    Object.assign({ id: 'p', name: 'P', modelName: 'm', features: [], default: true }, fields)).keyMissing;
  for (const local of [
    { provider: 'ollama', apiEndpoint: 'http://localhost:11434/v1/chat/completions' },
    { provider: 'lmstudio', apiEndpoint: 'http://localhost:1234/v1/chat/completions' },
    { provider: 'custom', apiEndpoint: 'http://127.0.0.1:8080/v1/chat/completions' },
    { provider: 'custom', apiEndpoint: 'http://192.168.1.20:11434/v1/chat/completions' },
  ]) {
    assert.equal(keyMissing({ apiKey: '', ...local }), false, JSON.stringify(local));
  }
  // A remote endpoint still does, whatever the preset is called.
  assert.equal(keyMissing({
    apiKey: '  ', provider: 'custom', apiEndpoint: 'https://api.example.com/v1/chat/completions',
  }), true);

  // The regression this file is named after: the default engine is key-free,
  // so a missing key is not an error and must not be reported as one.
  const status = ES.describeEngineStatus({ translationEngine: 'builtin', apiKey: '' }, probe());
  assert.equal(status.key, 'statusBuiltinReady');
  assert.equal(status.ok, true);
});

test('a page with no content script is a different answer from a slow one', () => {
  // No content script is not an engine status: the popup asks absentPageReason()
  // why, before any engine is named. Painting one anyway is a caller bug.
  assert.throws(() => ES.describeEngineStatus({ translationEngine: 'builtin' }, null), TypeError);
  assert.deepEqual(ES.describeAbsentPage('unsupported'), { key: 'statusPageUnsupported', detailKey: '', ok: false });
  assert.deepEqual(ES.describeAbsentPage('notInjected'), { key: 'statusPageNeedsReload', detailKey: '', ok: false });
  assert.throws(() => ES.describeAbsentPage(''), TypeError);

  // A probe that did not come back in time is not evidence of a problem, so
  // it must not paint the error state.
  const slow = ES.describeEngineStatus({ translationEngine: 'builtin' }, ES.UNKNOWN_PROBE);
  assert.equal(slow.ok, true);
  assert.equal(slow.key, 'ready');
});

test('an unusable engine says why, in the same words everywhere', () => {
  for (const reason of ['oldBrowser', 'insecureContext', 'noApi']) {
    const status = ES.describeEngineStatus({}, probe({ supported: false, reason }));
    assert.equal(status.key, 'statusBuiltinUnavailable');
    assert.equal(status.detailKey, ES.REASON_MESSAGE_KEYS[reason]);
    assert.equal(status.ok, false);
  }
  // An unsupported language pair is the same sentence with a different reason.
  const pair = ES.describeEngineStatus({}, probe({ availability: 'unavailable' }));
  assert.equal(pair.key, 'statusBuiltinUnavailable');
  assert.equal(pair.detailKey, 'builtinUnsupportedPair');
  assert.equal(pair.ok, false);
});

test('a language pack on its way is progress, not a fault', () => {
  for (const availability of ['downloadable', 'downloading']) {
    const status = ES.describeEngineStatus({}, probe({ availability }));
    assert.equal(status.key, 'statusBuiltinPreparing');
    assert.equal(status.ok, true);
  }
  // Answered, but the page's language is not settled yet. Nothing is known to
  // be wrong, so nothing is claimed to be.
  const unknown = ES.describeEngineStatus({}, probe({ availability: 'unknown' }));
  assert.equal(unknown.key, 'ready');
  assert.equal(unknown.ok, true);
});

test('a fallback that already happened outranks whatever the engine says now', () => {
  // Billing the user's own API is the one thing that must never pass in
  // silence, so it is reported even though the engine looks fine again.
  const status = ES.describeEngineStatus({}, probe({ lastFallback: { reason: 'needsDownload', at: 1 } }));
  assert.equal(status.key, 'statusEngineFellBack');
  assert.equal(status.detailKey, 'builtinNeedsDownload');
});

test('every reason the engine can raise has a sentence', () => {
  // The translate path's own reason codes, from the engine family.
  const source = engineSource();
  const block = source.slice(source.indexOf('const ENGINE_REASONS'));
  const codes = [...block.slice(0, block.indexOf('};')).matchAll(/:\s*'([a-zA-Z]+)'/g)].map(m => m[1]);
  assert.ok(codes.length >= 5, 'ENGINE_REASONS moved — this test is reading the wrong block');
  for (const code of [...codes, 'oldBrowser', 'insecureContext', 'noApi']) {
    assert.ok(ES.REASON_MESSAGE_KEYS[code],
      `noteFallback('${code}') would show the user an empty parenthesis`);
  }
});

test('a tab with no content script: never injected (reload) or never injectable', () => {
  // Chrome injects content scripts only into pages loaded after the extension
  // was installed or updated: every tab open before that has no receiver, and
  // reloading it is the whole fix. Pages Chrome never lets an extension script
  // stay unsupported, and so does a file:// page without "Allow access to file URLs".
  const cases = [
    ['https://example.com/a', false, 'notInjected'],
    ['http://localhost:3000/', false, 'notInjected'],
    ['file:///Users/me/a.html', true, 'notInjected'],
    ['file:///Users/me/a.html', false, 'unsupported'],
    ['chrome://extensions/', true, 'unsupported'],
    ['chrome-extension://abc/popup/popup.html', true, 'unsupported'],
    ['about:blank', true, 'unsupported'],
    ['edge://settings', true, 'unsupported'],
    ['https://chromewebstore.google.com/detail/x', true, 'unsupported'],
    ['https://chrome.google.com/webstore/detail/x', true, 'unsupported'],
    ['https://microsoftedge.microsoft.com/addons/detail/x', true, 'unsupported'],
    ['https://microsoftedge.microsoft.com/insider-addons', true, 'notInjected'],
    ['https://chrome.google.com/search', true, 'notInjected'],
    ['', true, 'unsupported'],
    [undefined, true, 'unsupported'],
  ];
  for (const [url, fileAccess, reason] of cases) {
    assert.equal(ES.absentPageReason(url, fileAccess), reason, `${url} (file access ${fileAccess})`);
  }
});

test('every key the status line can name exists in every language', () => {
  const keys = [
    'ready', 'apiNotConfigured', 'statusBuiltinReady', 'statusBuiltinPreparing',
    'statusBuiltinUnavailable', 'statusPageUnsupported', 'statusPageNeedsReload', 'reloadPage',
    'setShortcut', 'statusEngineFellBack',
    ...Object.values(ES.REASON_MESSAGE_KEYS)
  ];
  for (const lang of UI_LANGUAGES) {
    for (const key of new Set(keys)) {
      const text = getMessage(key, lang);
      assert.notEqual(text, key, `${lang} falls through to the key for '${key}'`);
      assert.equal(text, globalThis.I18N_MESSAGES[lang][key],
        `${lang} has no '${key}' of its own — it is borrowing English`);
    }
  }
});

// ------------------------------------------------------- the money question

test('falling back to the user own API is off unless they asked for it', () => {
  const source = engineSource();
  const fn = source.slice(source.indexOf('async function canFallBackToAI'));
  const body = fn.slice(0, fn.indexOf('\n  }'));
  // The synchronous half is its own predicate, fallbackAllowed(), because
  // subtitles ask it too; a site rule that pins the engine never falls back.
  assert.match(body, /if \(!fallbackAllowed\(\)\) return false;/,
    'canFallBackToAI no longer consults engineFallback, so the built-in engine can quietly start billing again');
  const allowed = source.slice(source.indexOf('function fallbackAllowed()'));
  assert.match(allowed.slice(0, allowed.indexOf('\n  }')),
    /return !siteEngine\(\) && settings\.engineFallback === 'allow-ai';/);
  // And the gate comes before the AI-config lookup, so no storage read happens
  // for a decision that is already made. P1-D: the lookup is the frame's AI
  // profiles mirror (ctx.aiProfiles), no longer a storage read of its own.
  assert.ok(body.indexOf('aiProfiles') > 0, 'the AI-config lookup moved; re-judge this ordering');
  assert.ok(body.indexOf('fallbackAllowed') < body.indexOf('aiProfiles'));
});

test('local-only is the default, in the one dictionary the content scripts read', () => {
  assert.equal(globalThis.DefaultSettings.CONTENT_DEFAULTS.engineFallback, 'local-only');
  // The settings page keeps its own dictionary (it is the form's initial
  // values, not a copy) — it must agree on this one.
  assert.match(repoFile('options/options.js'), /engineFallback: 'local-only'/);
  assert.match(repoFile('options/options.html'), /<option value="local-only"/);
});

test('a fallback that does happen leaves a trace the popup can read', () => {
  const source = engineSource();
  // Every branch that gives up on the built-in engine and posts to the service
  // worker instead has to say so.
  const calls = source.match(/noteFallback\(/g) || [];
  assert.ok(calls.length >= 3, 'a fallback path stopped recording itself');
  assert.match(source, /probeStatus/, 'the popup has no way to ask');
  // In memory, not storage: the trace belongs to this page and should die with it.
  const note = source.slice(source.indexOf('function noteFallback'));
  assert.doesNotMatch(note.slice(0, note.indexOf('\n  }')), /chrome\.storage/);
});

// ------------------------------------------------------------- the wiring

test('the probe reaches the only realm that can answer it', () => {
  // The popup's own isSecureContext is always true; the tab's may not be.
  assert.match(repoFile('popup/popup.js'), /type: 'PROBE_ENGINE'/);
  const messaging = repoFile('content/content-messaging.js');
  assert.match(messaging, /case 'PROBE_ENGINE'/);
  // It is the only asynchronous reply in that listener, so it is the only
  // branch that may hold the channel open.
  assert.equal((messaging.match(/return true;/g) || []).length, 1);
});

test('the status line has exactly one writer', () => {
  const popup = repoFile('popup/popup.js');
  // renderStatus() is it. A second place writing the text alone leaves the dot
  // saying the opposite — translationFailed used to show a green one — and a
  // second place touching the class leaves it stuck, because add() without a
  // matching remove() is how the error state became permanent.
  assert.equal((popup.match(/elements\.statusText\.textContent\s*=/g) || []).length, 1);
  assert.equal((popup.match(/classList\.(?:add|remove|toggle)\('status-error'/g) || []).length, 1);
  assert.match(popup, /classList\.toggle\('status-error'/, 'the error state is set but never cleared');

  // And nothing re-applies i18n over it: applyI18n() writes every [data-i18n]
  // element's textContent, so the status span must not be one of them.
  assert.doesNotMatch(repoFile('popup/popup.html'), /id="statusText"[^>]*data-i18n/);
});

test('engine-status.js is loaded wherever it is read', () => {
  // The engine module calls into it, so every page that loads the engine needs
  // it too — the settings page loads content-translation-engine.js to drive the
  // language-pack button, and reads the reason for its own status line.
  for (const page of ['popup/popup.html', 'options/options.html', 'onboarding/onboarding.html']) {
    assert.match(repoFile(page), /shared\/engine-status\.js/, `${page} is missing it`);
  }
  const js = JSON.parse(repoFile('manifest.json')).content_scripts
    .find(entry => entry.matches.includes('<all_urls>')).js;
  // No module system in the content scripts — order is the dependency graph.
  assert.ok(js.indexOf('shared/engine-status.js') >= 0, 'not in the content scripts at all');
  assert.ok(js.indexOf('shared/engine-status.js') < js.indexOf('content/content-translation-engine.js'));

  // engine-status.js no longer asks APICompat anything: whether the AI engine is
  // ready is the page's answer (probe.aiReady) or the service worker's (P1-D
  // §3.5). The popup read APICompat only through it, so the popup no longer
  // loads shared/api-compat.js at all; the other lists still load it for their
  // own readers, ahead of engine-status.js as before.
  assert.doesNotMatch(repoFile('shared/engine-status.js'), /APICompat/);
  assert.doesNotMatch(repoFile('popup/popup.html'), /shared\/api-compat\.js/);
  assert.doesNotMatch(repoFile('popup/popup.js'), /APICompat\./);
  const lists = {
    'manifest.json': (file) => js.indexOf(file),
    'options/options.html': (file) => repoFile('options/options.html').indexOf(`<script src="../${file}"></script>`),
    'onboarding/onboarding.html': (file) => repoFile('onboarding/onboarding.html').indexOf(`<script src="../${file}"></script>`),
  };
  for (const [name, at] of Object.entries(lists)) {
    assert.ok(at('shared/api-compat.js') >= 0, `${name} does not load shared/api-compat.js`);
    assert.ok(at('shared/api-compat.js') < at('shared/engine-status.js'),
      `${name} must load shared/api-compat.js before shared/engine-status.js`);
  }
});

test('every load list carries the whole engine family, after the lang-tags and spa-navigation it needs', () => {
  // The options page and the onboarding page do not go through the manifest;
  // each lists its own <script> tags one by one. A new file in the family that
  // only makes it into the manifest leaves those pages calling an
  // eng.toApiLang nobody put on the shelf the moment "download language pack"
  // is clicked — and no e2e clicks that button every day.
  const html = repoFile('options/options.html');
  const onboarding = repoFile('onboarding/onboarding.html');
  const js = JSON.parse(repoFile('manifest.json')).content_scripts
    .find(entry => entry.matches.includes('<all_urls>')).js;
  const lists = {
    'manifest.json': (file) => js.indexOf(file),
    'options/options.html': (file) => html.indexOf(`<script src="../${file}"></script>`),
    'onboarding/onboarding.html': (file) => onboarding.indexOf(`<script src="../${file}"></script>`),
  };
  for (const [name, at] of Object.entries(lists)) {
    for (const file of familyPaths('content/engine', 'content/content-translation-engine.js')) {
      assert.ok(at(file) >= 0, `${name} is missing ${file}`);
      assert.ok(at('shared/lang-tags.js') < at(file), `${name} must load shared/lang-tags.js before ${file}`);
    }
    // languages.js subscribes to SpaNavigation at load, with no existence check.
    assert.ok(at('shared/spa-navigation.js') >= 0, `${name} does not load shared/spa-navigation.js`);
    assert.ok(at('shared/spa-navigation.js') < at('content/engine/languages.js'),
      `${name} must load shared/spa-navigation.js before content/engine/languages.js`);
  }
});

// ----------------------------------------------- which engine, asked once

test('selectedEngine: the page answer first, the setting only when there is none', () => {
  const manualAi = { translationEngine: 'ai' };
  const manualBuiltin = { translationEngine: 'builtin' };
  // 页面答了（站点规则可能钉住了和设置不同的那个），设置不再说话。
  assert.equal(ES.selectedEngine(manualAi, { engine: 'builtin', availability: 'available' }), 'builtin');
  assert.equal(ES.selectedEngine(manualBuiltin, { engine: 'ai' }), 'ai');
  // 没探到、探测超时、页面没有内容脚本：退回设置。
  assert.equal(ES.selectedEngine(manualAi, null), 'ai');
  assert.equal(ES.selectedEngine(manualBuiltin, null), 'builtin');
  assert.equal(ES.selectedEngine(manualAi, ES.UNKNOWN_PROBE), 'ai');
  assert.equal(ES.selectedEngine({}, null), 'builtin');
  // 第三个值（D-479）：设置与页面都可能答 blab；不认识的值按内置读，和引擎同一个规则。
  assert.equal(ES.selectedEngine({ translationEngine: 'blab' }, null), 'blab');
  assert.equal(ES.selectedEngine(manualAi, { engine: 'blab' }), 'blab');
  assert.equal(ES.selectedEngine({ translationEngine: 'google' }, null), 'builtin');
  // 底栏也经过它：页面说 AI、档没配好，就是「没配置」，哪怕设置写着内置。
  const probeAi = { engine: 'ai', aiReady: false };
  const status = ES.describeEngineStatus({ ...manualBuiltin, apiKey: '' }, probeAi, ES.aiReady(probeAi));
  assert.equal(status.key, 'apiNotConfigured');
});

test('Blab Translation: the dot follows the account (blabAccess), never an API key', () => {
  // 点是在说「能用」：只有账户说 AVAILABLE 且今日额度没用完才绿（D-490 表外、D-497 F1）。
  // AI 的就绪与否不相干。
  const { AVAILABLE, SIGNED_OUT, PLAN_REQUIRED } = globalThis.Engines.BLAB_ACCESS;
  const blab = (access, dailyLimit = false) => ({ access, dailyLimit });
  for (const aiIsReady of [true, false, undefined]) {
    assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, aiIsReady, blab(AVAILABLE)),
      { key: 'engineBlab', detailKey: '', ok: true });
  }
  // 页面钉成 blab（站点规则）也一样问账户。
  assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'builtin' }, { engine: 'blab' }, false, blab(AVAILABLE)),
    { key: 'engineBlab', detailKey: '', ok: true });
  assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, blab(SIGNED_OUT)),
    { key: 'engineBlab', detailKey: 'blabStatusSignedOut', ok: false });
  assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, blab(PLAN_REQUIRED)),
    { key: 'engineBlab', detailKey: 'blabStatusPlanRequired', ok: false });
  // 账户读不到：没说能用，就不绿。
  assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, blab(null)),
    { key: 'engineBlab', detailKey: 'blabStatusUnknown', ok: false });
  // 没问账户就来画 blab 是调用方的错，不冒充任何一种状态；只给了旧式的一个值也是。
  assert.throws(() => ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true), TypeError);
  assert.throws(() => ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, AVAILABLE), TypeError);
  assert.throws(() => ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, { access: AVAILABLE }), TypeError);
});

test('Blab Translation (D-497 F1): today\'s allowance spent is never green, and says so', () => {
  const { AVAILABLE, SIGNED_OUT, PLAN_REQUIRED } = globalThis.Engines.BLAB_ACCESS;
  const spent = { key: 'engineBlab', detailKey: 'blabStatusDailyLimit', ok: false };
  assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, { access: AVAILABLE, dailyLimit: true }), spent);
  // 账户读不到，但闩说用完了：用完了是知道的那一句。
  assert.deepEqual(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true, { access: null, dailyLimit: true }), spent);
  // 没登录、没订阅排在前面：那是要用户去办的，额度自己会回来。
  assert.equal(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true,
    { access: SIGNED_OUT, dailyLimit: true }).detailKey, 'blabStatusSignedOut');
  assert.equal(ES.describeEngineStatus({ translationEngine: 'blab' }, ES.UNKNOWN_PROBE, true,
    { access: PLAN_REQUIRED, dailyLimit: true }).detailKey, 'blabStatusPlanRequired');
});

test('Engines.blabAllowanceSpent: billing/me\'s used reaching its limit on an available account', () => {
  const E = globalThis.Engines;
  const account = (blabTranslation, signedIn = true) => ({ signedIn, blabTranslation });
  assert.equal(E.blabAllowanceSpent(account({ available: true, limit: 100, used: 100 })), true);
  assert.equal(E.blabAllowanceSpent(account({ available: true, limit: 100, used: 120 })), true);
  assert.equal(E.blabAllowanceSpent(account({ available: true, limit: 100, used: 99 })), false);
  // 没有数字就没说用完（老服务端、不计量的套餐）。
  assert.equal(E.blabAllowanceSpent(account({ available: true })), false);
  assert.equal(E.blabAllowanceSpent(account({ available: true, limit: 100 })), false);
  // 没订阅、没登录：那是另一个问题（blabAccess），这里不答是。
  assert.equal(E.blabAllowanceSpent(account({ available: false, limit: 0, used: 0 })), false);
  assert.equal(E.blabAllowanceSpent(account({ available: true, limit: 100, used: 100 }, false)), false);
  assert.equal(E.blabAllowanceSpent({ signedIn: false }), false);
  assert.equal(E.blabAllowanceSpent(null), false);
});

test('aiReady: the page answers first, the worker only when there is no page, a slow page is ready', () => {
  // 页面按站点规则选档，它说了算；SW 的答复（不带站点规则）此时不看。
  assert.equal(ES.aiReady({ engine: 'ai', aiReady: false }, true), false);
  assert.equal(ES.aiReady({ engine: 'builtin', aiReady: true }), true);
  // 没有内容脚本：问 SW 的那个答复。
  assert.equal(ES.aiReady(null, false), false);
  assert.equal(ES.aiReady(null, true), true);
  // 探测超时不是出了问题的证据：当作就绪，让真正的请求去报真实原因。
  assert.equal(ES.UNKNOWN_PROBE.aiReady, true);
  assert.equal(ES.aiReady(ES.UNKNOWN_PROBE), true);
  // 没有答复就是调用方的错，不冒充「未配置」。
  assert.throws(() => ES.aiReady(null), TypeError);
  assert.throws(() => ES.aiReady({ engine: 'ai' }), TypeError);
});

test('the popup asks selectedEngine and aiReady for both the footer and the no-key gate', () => {
  const popup = repoFile('popup/popup.js');
  assert.match(repoFile('shared/engine-status.js'),
    /function describeEngineStatus\(settings, probe, aiIsReady, blab\) \{\n\s*const engine = selectedEngine\(settings, probe\);/);
  assert.match(popup, /const engine = EngineStatus\.selectedEngine\(settings, lastEngineProbe\);\n\s*if \(translatesText\(\) && engine === 'ai' && !\(await pageAiReady\(lastEngineProbe\)\)\)/);
  assert.match(popup, /const \[aiIsReady, blab\] = await Promise\.all\(\[pageAiReady\(probe\), pageBlab\(settings, probe\)\]\);\n\s*if \(!pageQueryCurrent\(query\)\) return false;\n\s*renderStatus\(EngineStatus\.describeEngineStatus\(settings, probe, aiIsReady, blab\)\);/);
  // 账户只在这一页走 Blab 时才问，引擎同样经 selectedEngine 定。
  assert.match(popup, /if \(EngineStatus\.selectedEngine\(settings, probe\) !== 'blab'\) return undefined;/);
  // 没有页面答复时问 SW，且只问 page 这一个功能。
  assert.match(popup, /chrome\.runtime\.sendMessage\(\{ type: 'AI_PROFILES_READY', feature: 'page' \}\)/);
});

// 引擎设置（手动 / 自动两张开关与回退）只有这几处直接读：引擎一族自己
// （engineSource()，站点规则的钉住在那里并进来）和 EngineStatus.selectedEngine。
// 别处直接读就是绕过了站点规则的第二个答案 —— P1-B 之前 popup 两处、字幕一处就是
// 这样。
//
// 扫描范围是扩展里跑的全部产品代码目录（SCANNED）。不扫的目录各有理由，列在
// EXEMPT / NOT_PRODUCT 里；仓库顶层再多出一个带 .js 的目录，这条测试先红，逼着
// 新目录进其中一张表，而不是悄悄漏在扫描外面。
const SCANNED = ['background/', 'content/', 'offscreen/', 'pdf/', 'popup/', 'shared/'];
const EXEMPT = {
  // 设置页就是编辑这几项设置的地方：读出来填表、写回去。
  'options/': 'the settings page edits these settings',
  // 首次引导把设置读出来填进表单（onboarding.js 的引擎选单）。
  'onboarding/': 'onboarding reads the settings to fill its engine form',
};
const NOT_PRODUCT = {
  // 语言文件里的同名键是文案键（`translationEngine: '翻译引擎'`），不是读设置。
  'i18n/': 'copy strings keyed by the same names',
  // 开发脚本（提交信息检查、图标生成、注入测量），不进扩展包。
  'scripts/': 'development scripts, not shipped',
  // 品牌图标与宣传图的绘制脚本（npm run icons），只产出 PNG，不进扩展包。
  'brand/': 'brand artwork drawing scripts, not shipped',
  // 第三方库，不归我们管。
  'vendor/': 'third party code',
  'test/': 'tests',
  'node_modules/': 'dependencies',
};

// 四种直读写法：点号、getSetting('…')、方括号、解构赋值（`const { x } = settings`、
// 带改名的 `{ x: y } =`）。函数参数里的解构（`function f({ engineFallback })`）不认：
// 值是调用方传进来的，读在调用方那里——shared/language-pack.js 的 describe 就是这
// 种，调用方只有 options/ 和 onboarding/。
const NAMES = 'engineFallback|translationEngine|autoTranslateEngine';
const READS = [
  new RegExp(`(?:\\.|getSetting\\(\\s*['"\`])(?:${NAMES})\\b`, 'g'),
  new RegExp(`\\[\\s*(['"\`])(?:${NAMES})\\1\\s*\\]`, 'g'),
  new RegExp(`\\{[^{}]*\\b(?:${NAMES})\\b[^{}]*\\}\\s*=(?![=>])`, 'g'),
];
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
const directReads = (text) => READS.flatMap((re) => [...stripComments(text).matchAll(re)].map((m) => m[0]));

test('nobody outside the engine reads the engine settings directly', () => {
  const root = new URL('../../', import.meta.url);
  const allowed = new Set(['shared/engine-status.js', 'content/content-translation-engine.js']);
  const hasJs = (rel) => readdirSync(new URL(rel, root), { withFileTypes: true, recursive: true })
    .some((entry) => entry.isFile() && entry.name.endsWith('.js'));
  const topDirs = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => `${entry.name}/`)
    .filter((rel) => rel === 'node_modules/' || hasJs(rel));
  const unclassified = topDirs.filter((rel) => !SCANNED.includes(rel) && !(rel in EXEMPT) && !(rel in NOT_PRODUCT));
  assert.deepEqual(unclassified, [], 'every top level directory with scripts is scanned or listed with a reason');

  const files = [];
  const walk = (rel) => {
    for (const entry of readdirSync(new URL(rel, root), { withFileTypes: true })) {
      const next = `${rel}${entry.name}`;
      if (entry.isDirectory()) walk(`${next}/`);
      else if (entry.name.endsWith('.js') && !allowed.has(next) && !next.startsWith('content/engine/')) files.push(next);
    }
  };
  for (const dir of SCANNED) walk(dir);
  assert.ok(files.length >= 105, `only ${files.length} files scanned`);
  assert.ok(files.some((rel) => rel.startsWith('offscreen/')) && files.some((rel) => rel.startsWith('pdf/')));
  const offenders = [];
  for (const rel of files) {
    for (const read of directReads(repoFile(rel))) offenders.push(`${rel}: ${read}`);
  }
  assert.deepEqual(offenders, []);
});

test('the direct read scan knows each way of writing a read, and not a parameter or a literal', () => {
  const reads = [
    "settings.translationEngine === 'ai';",
    "caps.getSetting('engineFallback') !== 'allow-ai';",
    "const engine = settings['autoTranslateEngine'];",
    'const { translationEngine } = settings;',
    'const { apiKey, engineFallback: fallback } = await load();',
  ];
  for (const sample of reads) assert.equal(directReads(sample).length, 1, sample);
  const notReads = [
    'function describe(engine, { targetLang, engineFallback }) {',
    "ES.describeEngineStatus({ translationEngine: 'ai', apiKey: '' }, null);",
    "if (a === { translationEngine: 'ai' }) return;",
    "// settings.translationEngine in a comment",
  ];
  for (const sample of notReads) assert.equal(directReads(sample).length, 0, sample);
});
