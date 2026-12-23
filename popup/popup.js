// DOM Elements
const elements = {
  translatePage: document.getElementById('translatePage'),
  translatePageLabel: document.getElementById('translatePageLabel'),
  translatePageShortcut: document.getElementById('translatePageShortcut'),
  translationOnlyShortcut: document.getElementById('translationOnlyShortcut'),
  toggleGlobalAuto: document.getElementById('toggleGlobalAuto'),
  globalAutoStatus: document.getElementById('globalAutoStatus'),
  toggleSiteAuto: document.getElementById('toggleSiteAuto'),
  siteAutoStatus: document.getElementById('siteAutoStatus'),
  stopSiteAuto: document.getElementById('stopSiteAuto'),
  stopSiteAutoLabel: document.getElementById('stopSiteAutoLabel'),
  togglePagePause: document.getElementById('togglePagePause'),
  pagePauseLabel: document.getElementById('pagePauseLabel'),
  pickSiteRegion: document.getElementById('pickSiteRegion'),
  openSettings: document.getElementById('openSettings'),
  comicTranslatePage: document.getElementById('comicTranslatePage'),
  comicColorizePage: document.getElementById('comicColorizePage'),
  setShortcut: document.getElementById('setShortcut'),
  reloadPage: document.getElementById('reloadPage'),
  statusText: document.getElementById('statusText')
};

// Default settings
//
// 只列这个面板真正读的那几个键。
const defaultSettings = {
  translationEngine: 'builtin',
  autoTranslate: true,
  uiLanguage: '',
  theme: 'light',
  // 「显示」那一行（popup-display.js）
  showTranslationOnly: false,
  translationStyle: 'default',
  // 「目标语言」那一行（popup-target-lang.js）。空串是「跟随浏览器」，显示时由
  // TargetLang.effective 换成浏览器语言，和另外几处默认值表是同一个答案。
  targetLang: ''
};

// popup 开着时问标签页的两件事 —— 内置引擎能不能用（PROBE_ENGINE）、这一页的
// 状态（AUTO_PAGE_STATE）—— 都只有已注入的 content script 答得出，而它可能正
// 忙。这两条往返要有上限：popup 是个当场要出结果的面板，宁可先说「不知道」，也
// 不能挂在那儿转。两处共用 raceReply() 这一个上限。
const TAB_REPLY_TIMEOUT_MS = 300;
const PROBE_TIMED_OUT = 'timeout';

/**
 * 等 `pending` 至多 `ms` 毫秒；过了就先答 PROBE_TIMED_OUT。
 *
 * 不取消 `pending` —— 调用方手里还攥着它，迟到的答复照样拿得到（见
 * refreshPageRows 的补画）。哨兵是个字符串，和 sendToActiveTab 的 null（「这一页
 * 没有接收端」）是两句不同的话，别把它们揉成一个。
 */
function raceReply(pending, ms) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(PROBE_TIMED_OUT), ms);
  });
  return Promise.race([pending, deadline]).finally(() => clearTimeout(timer));
}

// Apply theme
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

// Current UI language
let currentUILang = 'en';

// i18n helper
function t(key) {
  return getMessage(key, currentUILang);
}

// Apply i18n to page
function applyI18n(lang) {
  currentUILang = getUILanguage(lang);
  TargetLang.mark(document.documentElement, currentUILang);
  
  // Update all elements with data-i18n attribute
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    const text = t(key);
    if (text && text !== key) {
      el.textContent = text;
    }
  });
  // 只剩图标的按钮（底栏的设置）把那句话挂在 title 上。
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    const key = el.getAttribute('data-i18n-title');
    const text = t(key);
    if (text && text !== key) {
      el.title = text;
    }
  });
}

// Initialize
//
// 按钮先接上，再去问任何人。这一页的每一个问题（存储、标签页、service worker）
// 都可能慢：内容脚本正忙着译一大页时，AUTO_PAGE_STATE 能晚回好几秒。以前监听器
// 排在那一问后面，点「翻译此页」在这几秒里什么都不会发生 —— 按钮画出来了，却是
// 死的。所以这里一个 await 都没有：监听器同步绑上，其余的各自跑、各自画。
document.addEventListener('DOMContentLoaded', () => {
  setupEventListeners();
  setupPdfSection();
  refreshComicSection().catch((error) => console.error('Failed to read comic settings:', error));
  checkStatus();
});

/**
 * Show or hide the two comic entry points.
 *
 * Purely a storage read: the account, its sign-in state and the monthly
 * allowance are all reported in Settings now, so the popup no longer waits on a
 * network round-trip to draw a list of buttons. The local token is enough to
 * know whether this device has an account at all — see shared/account-gate.js.
 *
 * Signed out shows them too: the page asks for a sign-in when the job is
 * refused for want of one, and once the user signs in from that prompt the
 * same job carries on (runJob() in content/content-comic-translation.js).
 */
async function refreshComicSection() {
  // Off means gone, not greyed out: the user turned the feature off.
  const comicOff = await AccountGate.readFeatureState('enableComicTranslation') === AccountGate.FEATURE_STATES.OFF;
  offerMediaRow('comic', elements.comicTranslatePage, !comicOff);
  elements.comicColorizePage.hidden = comicOff;
}

/**
 * Whether the dedicated "translate this comic page" / "translate this PDF" row
 * is on screen. Two facts decide it, learned at different moments, so they are
 * kept apart and only drawMediaRows writes `hidden`:
 *
 * - offered: the row means something here (comic: the feature is not off;
 *   PDF: not off and the tab is a PDF) — refreshComicSection and
 *   refreshPdfSection hand it in through offerMediaRow.
 * - the page's own "Translate page" row has taken it over: the page answered
 *   that this click IS a comic or a PDF translation (pageState.toggle.kind,
 *   ctx.pageToggle), and that row already reads the same words. Two rows
 *   saying "Translate This PDF" is one too many. With no answer from the page
 *   that row is plain "Translate page", so the dedicated one stays.
 *
 * Colorize has no counterpart on the page row and is not covered here.
 */
const mediaRows = {};

function offerMediaRow(kind, element, offered) {
  mediaRows[kind] = { element, offered };
  drawMediaRows();
}

function drawMediaRows() {
  for (const [kind, row] of Object.entries(mediaRows)) {
    row.element.hidden = !row.offered || (!!pageState && pageState.toggle.kind === kind);
  }
}

// Everything the popup asks a tab is about the page the address bar shows, and
// the content script runs in every frame of it (all_frames): without a frameId
// the first frame to answer wins, and an iframe's answer would paint the
// iframe's host as "this site".
const TOP_FRAME = { frameId: 0 };

// The context menu is the natural home for this, but comic hosts disable it
// often enough that the popup has to be able to start a page on its own. No
// srcUrl to send — the content script picks the page(s) on screen.
async function onComicPageAction(mode) {
  try {
    const tab = await activeTab();
    if (!tab?.id) return;
    chrome.tabs.sendMessage(tab.id, {
      type: 'COMIC_TRANSLATE_PAGE',
      mode,
      pageUrl: tab.url || ''
    }, TOP_FRAME);
    window.close();
  } catch (error) {
    console.error('Failed to start comic job:', error);
  }
}

// ---------------------------------------------------------------------------
// 这一页的三行动作
//
// 一次 AUTO_PAGE_STATE 往返带回这一页的全部事实：主机名、有没有译文、自动翻译
// 此刻停在哪个状态。三行同时从这一份快照画出来 —— 分三次问的话，用户在中间那
// 一刻点了悬浮球，popup 就会拿着三个互相矛盾的答案画出一张脸。
//
// 没有接收端的页面（chrome://、应用商店、还没注入完的标签页）拿到的是 null，
// 那时只留「翻译此页」一行：另外两行在那种页面上没有任何可做的事，摆在那儿只
// 是一个点了没反应的按钮。
// ---------------------------------------------------------------------------

// 自动翻译真的在管这一页的那几个状态 —— **只决定「暂停这一页」那一行在不在**。
//
// off 不在其中：那时「暂停」无事可停。
//
// **站点那一行不看它。**「这一页此刻在不在翻」和「这个站点开着自动翻」是两句
// 话，中间隔着一次一次性的「翻译这一页」（见 siteAutoOn()）。
const AUTO_ACTIVE = new Set(['idle', 'running', 'paused', 'error']);

// 这一行该写「继续」而不是「暂停」的状态。和页面那边 resumeCurrentPage() 的门
// 是同一道（PAUSED 或 ERROR）—— 那边早就支持把出错的一页重跑，这边要是只认
// paused，按钮就印着「暂停」，点下去把 ERROR 变成 PAUSED，用户得重开 popup 再
// 点一次才轮到重试。出错的一页正是最需要一下点中的那一页。
const AUTO_RESUMABLE = new Set(['paused', 'error']);

let pageState = null;

// popup 问的「这一页」：打开 popup 的那个窗口里正在看的标签页。
async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function sendToActiveTab(message) {
  try {
    const tab = await activeTab();
    const tabId = tab && tab.id;
    if (typeof tabId !== 'number') return null;
    return (await chrome.tabs.sendMessage(tabId, message, TOP_FRAME)) || null;
  } catch (error) {
    // “Could not establish connection” —— 这一页没有 content script。是答案，不是故障。
    return null;
  }
}

// 命令名 → 印它键位的那块 kbd。
const SHORTCUT_KBDS = {
  'toggle-translate-page': elements.translatePageShortcut,
  'toggle-translation-only': elements.translationOnlyShortcut,
};

/**
 * 键位印的是 chrome.commands.getAll() 报的那一个，不是 manifest 里写的那一个。
 * 用户在 chrome://extensions/shortcuts 里改掉、或者和别的扩展撞了被 Chrome 收
 * 走之后，manifest 那行就成了假话；Chrome 报空字符串时这块 kbd 直接不出现。
 */
async function refreshShortcutHint() {
  // 读不到就抛（checkStatus 记一次）：不知道有没有键位时，既不印键也不劝人去设。
  const commands = await chrome.commands.getAll();
  for (const [name, kbd] of Object.entries(SHORTCUT_KBDS)) {
    const found = commands.find((command) => command.name === name);
    const shortcut = (found && found.shortcut) || '';
    kbd.textContent = shortcut;
    kbd.hidden = !shortcut;
  }
  // 主按钮没有键位：多半是别的扩展先占了建议键（Chrome 只在全新安装时给建议键，
  // 撞了就不给），给一条去改的路。
  elements.setShortcut.hidden = !!elements.translatePageShortcut.textContent;
}

// chrome://extensions/shortcuts 页面开不了，SW 开（和页面上那条媒体提示同一条路）。
// 开不了就留着 popup、在这一层记一次。
async function openShortcutSettings() {
  try {
    const reply = await chrome.runtime.sendMessage({ type: 'OPEN_SHORTCUT_SETTINGS' });
    if (!reply || !reply.ok) throw new Error(reply ? reply.error : 'no reply');
    window.close();
  } catch (error) {
    console.error('Blab Translation: opening shortcut settings failed', error);
  }
}

/**
 * 这一下按下去会不会用 AI 那一路去翻这一页的文字。
 *
 * 页面答这一下是什么（pageState.toggle，ctx.pageToggle：kind 是 pdf / comic /
 * text，restores 是不是还原）。PDF 和漫画走的是账户的服务器额度，不碰用户的 AI
 * 配置；还原是纯 DOM，一个请求都不发。剩下的才可能开译 —— 没译文当然是译，
 * **译文藏着那种也是**：页面那边走的是 `translatePage()`，放出旧译文的同时把这一页
 * 新长出来的块补上，那些块要花钱。没有页面答复（这一页没有内容脚本）也算：
 * 那一下送不出去，门拦不拦都一样。
 */
function translatesText() {
  return !pageState || (pageState.toggle.kind === 'text' && !pageState.toggle.restores);
}

/**
 * 站点那一行印「开」还是「关」—— 画它的时候和点它的时候问的必须是同一句，否则
 * 用户看见「开」、点下去写的却是一条「开」的规则。所以两处共用这一个。
 *
 * 问的是**这个站点自己会不会翻这一页**。不是 siteRules 里写了什么，也不是这一
 * 页此刻在不在翻 —— 两头都会撒谎：
 *
 *   - 只看规则表：x.com 内置就是 always，表里一条没有，写「关」是撒谎；
 *   - 只看状态：用户在一个没设过规则的站点上点一次「翻译这一页」（没勾「总是」），
 *     这一页确实在翻，可站点一条规则都没落地。写「开」是撒谎，而他顺手去点那个
 *     看起来已经开着的开关，写进去的是一条**永久的 never** —— 他想开，反倒关死
 *     了。popup 问完就不再听，这个字会一直错到它关掉。
 *
 * 这句话只有页面答得了（规则表、内置名单、黑名单、总开关、他在这一页表过的态，
 * 全在它那边），所以它由 AUTO_PAGE_STATE 一起带回来，popup 只管读。
 */
function siteAutoOn() {
  return !!(pageState && pageState.auto && pageState.auto.siteAuto);
}

function renderPageRows() {
  const auto = pageState && pageState.auto;
  const status = auto ? auto.status : '';

  // ① 这个站点。「开」是什么意思见 siteAutoOn()。
  const siteRow = !!(pageState && pageState.host);
  elements.toggleSiteAuto.hidden = !siteRow;
  if (siteRow) {
    const on = siteAutoOn();
    // 黑名单这一行是死的，不是关着的。阶梯上黑名单排在所有站点规则前面，所以往
    // 规则表里写一条 always 下去，这一页照样不翻 —— 点了没反应还不是最糟的，最
    // 糟的是这一点顺手把总开关打开了，别的站点全跟着自动翻起来，而他本来只想管
    // 眼前这一个。灰掉，并且把为什么写在 title 上。
    //
    // 问的是页面单独回的那两句，不是 auto.reason：总开关关着时 reason 是
    // GLOBAL_OFF，黑名单被它整个遮住 —— 那正是这个开关最该灰着的时候。
    //
    // 「灰不灰」和「为什么灰」是两个问题，答案来自两处但同一个主人：
    // 前者是 SiteRules.siteRuleWritable()，和字幕菜单、悬浮球菜单第一项问的
    // 是同一句话；后者是页面回的 blockReason 枚举（SiteRules.blockReason()），
    // popup 只按它在 AutoReasonKeys 里取那句话，不自己重判是黑名单还是内置
    // never —— 手上没有内置表，判了也是猜（R33 D-360 F3）。从前这里只问黑名单，于是
    // file:// 页面上这一行看起来能点 —— 按下去 setSiteAuto 抛，用户拿到的是
    // 一句「没存上」，而另外两处早就把它灰掉了。
    //
    // 缺省朝「灰掉」那边倒：扩展刚更新、这一个标签页里跑的还是旧的内容脚本时，
    // 这个字段是 undefined。灰着的行点不动，画成能点的行按下去会把总开关打开。
    const writable = !!pageState.ruleWritable;
    elements.toggleSiteAuto.disabled = !writable;
    elements.toggleSiteAuto.setAttribute('aria-pressed', String(on));
    elements.siteAutoStatus.textContent = on ? t('on') : t('off');
    elements.toggleSiteAuto.title = pageState.blockReason
      ? t(AutoReasonKeys[pageState.blockReason])
      : pageState.host;
  }

  // ①b 不再自动翻译这个站点。字幕在一个没设过规则的站点上照翻（闸门问的是「没
  //    被明令拒绝」），上一行却印着「关」—— 那一行不改画法，理由见 siteAutoOn()。
  //    露不露由页面答（captionStopSite），和播放器菜单里同一行是同一个函数。
  const stopRow = !!(siteRow && pageState.captionStopSite);
  elements.stopSiteAuto.hidden = !stopRow;
  if (stopRow) {
    elements.stopSiteAutoLabel.textContent =
      t('autoStopSite').replace('{site}', SiteRules.siteLabel(pageState.host));
  }

  // ② 翻译 / 还原。印哪个字由页面答（toggle.label）：PDF 页是「翻译此 PDF」，
  //    长条漫画是「翻译本页漫画 / 显示原图」，其余是「翻译此页 / 收起译文」——
  //    悬浮球的 title 问的是同一个 ctx.pageToggle。
  elements.translatePageLabel.textContent = pageState ? t(pageState.toggle.label) : t('translateCurrentPage');
  drawMediaRows();

  // ③ 暂停 / 继续这一页。
  const pauseRow = AUTO_ACTIVE.has(status);
  elements.togglePagePause.hidden = !pauseRow;
  if (pauseRow) {
    elements.pagePauseLabel.textContent =
      AUTO_RESUMABLE.has(status) ? t('popupResumePage') : t('popupPausePage');
  }

  // ④ 调整本站翻译区域。开得了开不了只有页面知道（顶层 frame、主机名写得成
  //    规则键），悬浮球菜单画不画这一项问的是同一个函数（ctx.picker.canOpen）。
  elements.pickSiteRegion.hidden = !(pageState && pageState.pickerAvailable);
}

// 每问一次页面状态就翻一页。迟到的答复只在它还是最新一问时才画 —— 否则一次
// 点击之后的新快照会被开 popup 时那一问的旧答复盖掉。
let pageStateGeneration = 0;

/**
 * 问页面要一份快照，画那三行。
 *
 * `deadline` 只给 popup 刚打开的那一次：内容脚本忙的时候，那几行先按「不知道」
 * 画（pageState = null，和没有内容脚本的页面同一个样子：只剩「翻译此页」），答复
 * 迟到了再补画。点击之后的重问不带上限 —— 暂停那一行要拿**真**状态来决定这一下
 * 按不按，超时的「不知道」会让那一下静静地什么都不做。
 */
async function refreshPageRows({ deadline = false } = {}) {
  const generation = ++pageStateGeneration;
  const pending = sendToActiveTab({ type: 'AUTO_PAGE_STATE' });
  const first = deadline ? await raceReply(pending, TAB_REPLY_TIMEOUT_MS) : await pending;
  if (generation !== pageStateGeneration) return;
  pageState = first === PROBE_TIMED_OUT ? null : first;
  renderPageRows();
  if (first !== PROBE_TIMED_OUT) return;

  const late = await pending;
  if (generation !== pageStateGeneration) return;
  pageState = late;
  renderPageRows();
}

/**
 * 站点开关。开写 always、关写 never，开的时候顺带打开总开关 —— 这几条规矩和
 * 它们的理由都在 SiteRules.setSiteAuto() 里。界面上每一处写「这个站点自动翻」
 * 的地方说的都是这同一句话，所以走的都是那一份实现。
 */
async function toggleSiteAuto() {
  if (!pageState || !pageState.host) return;
  // 键盘能走到一个 disabled 的按钮上、扩展页面也能被脚本点，所以画面上灰掉之外
  // 这里再挡一道：写不进去的站点，别让这一下的副作用（开总开关）自己跑掉。
  if (!pageState.ruleWritable) return;
  const on = siteAutoOn();
  try {
    await SiteRules.setSiteAuto(pageState.host, !on);
  } catch (error) {
    // 这条写入是会失败的：同步存储每项 8KB，站点规则表按域名一路长下去。
    // 失败了就得说一声——开关是个乐观控件，它已经在用户眼里动过了，而规则没
    // 写进去，页面下一次打开照旧。一行控制台日志只有我们看得见。
    console.error('Failed to write site rule:', error);
    showStatus('popupSiteRuleFailed', false);
    await refreshPageRows();
    return;
  }
  // 规则一落地，页面那边的调度层就会重判重跑（siteRules 在 RESTART_KEYS 里）。
  // 它跑完才知道新状态是什么，所以这里重新问一次页面，而不是自己猜一个画上去。
  await refreshPageRows();
}

/**
 * 自动翻译总开关那一行。只从存储画：checkStatus 读的那一次，之后是 onChanged ——
 * 设置页、站点那一行（开一个站点顺带打开总开关，见 SiteRules.setSiteAuto）写的
 * 都是同一个键，这一行跟着存储走，不自己猜。写失败时存储没变，这一行也就不动。
 *
 * 存储答复以前没有值：popup.html 里按钮是 disabled、没有 aria-pressed。这里第一次
 * 画才把它启用，而且先写 aria-pressed 再启用 —— 能按的那一刻它说的就是存储里的
 * 值。读存储失败就一直灰着（checkStatus 打日志），不拿一个默认值冒充。
 */
let globalAuto;

function renderGlobalAuto(on) {
  globalAuto = on;
  elements.toggleGlobalAuto.setAttribute('aria-pressed', String(on));
  elements.globalAutoStatus.textContent = on ? t('on') : t('off');
  elements.globalAutoStatus.hidden = false;
  elements.toggleGlobalAuto.disabled = false;
}

/**
 * 点总开关：写 autoTranslate 的反面。页面那边的调度层听着这个键（RESTART_KEYS），
 * 关掉的那一刻当场停；写完重新问一次页面，暂停那一行和站点那一行跟着变。
 */
async function toggleGlobalAuto() {
  try {
    await chrome.storage.sync.set({ autoTranslate: !globalAuto });
  } catch (error) {
    console.error('Failed to write autoTranslate:', error);
    showStatus('popupAutoSettingFailed', false);
    return;
  }
  await refreshPageRows();
}

function watchGlobalAuto() {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !('autoTranslate' in changes)) return;
    renderGlobalAuto(changes.autoTranslate.newValue !== false);
  });
}

/**
 * 「不再自动翻译 {site}」—— 只写 never，写入还是 SiteRules.setSiteAuto 那一份。
 * 失败的处理、写完重新问页面，都和上面那一行一样。
 */
async function stopSiteAuto() {
  if (!pageState || !pageState.host || !pageState.captionStopSite) return;
  try {
    await SiteRules.setSiteAuto(pageState.host, false);
  } catch (error) {
    console.error('Failed to write site rule:', error);
    showStatus('popupSiteRuleFailed', false);
  }
  await refreshPageRows();
}

/** 打开页内拾取器。拾取器画在页面上，popup 留着会挡住它。 */
async function openRulePicker() {
  const reply = await sendToActiveTab({ type: 'OPEN_RULE_PICKER' });
  if (!reply || !reply.opened) {
    await refreshPageRows();
    return;
  }
  window.close();
}

async function togglePageTranslation() {
  const reply = await sendToActiveTab({ type: 'TOGGLE_PAGE_TRANSLATION' });
  if (!reply) {
    // 没人接：这一页没有内容脚本。说清楚是要重载还是根本译不了，而不是「翻译失败」。
    setPageReach(await activeTabAbsentReason());
    return;
  }
  if (reply.action === 'translating') showStatus('translating');
  // 还原是当场就看得见的，popup 没必要再留着挡视线。
  window.close();
}

/**
 * 「暂停 / 继续这一页」。
 *
 * 这颗按钮是 popup 打开那一刻画的，而那一页还在跑。popup 问完就不再听
 * （refreshPageRows 是一问一答，没有任何东西会把新状态推过来），所以他盯着这颗
 * 按钮的这几秒里，那一轮可能已经失败了。
 *
 * 拿开着时那份快照去写的样子：他看着「暂停」点下去，送出去的是 paused:true，
 * 而这一页此刻停在 ERROR —— 从 popup 来的这一下不带 cause:'hidden'，
 * pauseCurrentPage 里那道 ERROR 守卫拦不住它（content-auto-translate.js:568），
 * 于是「出错」被改写成「已暂停」，那句「为什么停了」就此没人说得出，而那一行本
 * 来正是他重试的入口。
 *
 * 所以点下去先重新问一页。状态要是变过，这一下瞄的其实是另一颗按钮 —— 重画就
 * 够了，不替他按。标签当场从「暂停」变成「继续」，他看得见发生了什么。
 */
async function togglePagePause() {
  const drawn = pageState && pageState.auto ? pageState.auto.status : '';
  await refreshPageRows();
  const live = pageState && pageState.auto ? pageState.auto.status : '';
  if (!AUTO_ACTIVE.has(live)) return;
  if (AUTO_RESUMABLE.has(drawn) !== AUTO_RESUMABLE.has(live)) return;
  const auto = await sendToActiveTab({
    type: 'SET_AUTO_PAUSED', paused: !AUTO_RESUMABLE.has(live)
  });
  if (pageState) pageState.auto = auto;
  renderPageRows();
}

// Check API status and float ball state
async function checkStatus() {
  try {
    const settings = await chrome.storage.sync.get(defaultSettings);
    
    // Apply theme
    applyTheme(settings.theme || 'light');
    
    applyI18n(settings.uiLanguage);
    setupDisplayRow(settings);
    setupTargetLangRow(settings);
    
    renderGlobalAuto(settings.autoTranslate !== false);
    // 三问互不相干，一起发：引擎那一问以前排在页面状态后面，平白多等一轮。
    await Promise.all([
      refreshPageRows({ deadline: true }),
      refreshShortcutHint(),
      refreshEngineStatus(settings)
    ]);
  } catch (error) {
    console.error('Failed to check status:', error);
  }
}

/**
 * 问当前标签页：内置引擎在你那儿能用吗。
 *
 * 三种结果，含义互不相同，绝不能揉成一个：
 *   一个 probe 对象  —— content script 如实回答了
 *   PROBE_TIMED_OUT —— 它在那儿，只是没来得及答；这不是故障的证据
 *   null            —— 这一页压根没有 content script（chrome:// 、应用商店、
 *                      未注入的标签页），那是个答案，不是一次失败
 */
async function probeActiveTabEngine() {
  // sendToActiveTab 已经把「没有接收端」「没有标签页」都答成 null。
  return raceReply(sendToActiveTab({ type: 'PROBE_ENGINE' }), TAB_REPLY_TIMEOUT_MS);
}

// 最近一次探测的答复（refreshEngineStatus 写）。「翻译此页」的 key 拦截也读它：
// 这一页用哪个引擎、用哪个 AI 配置档都要问页面（站点规则可能钉住了引擎或档），
// 不能只看设置。还没探到、探测超时或页面没有内容脚本时，EngineStatus.selectedEngine
// 退回设置。
let lastEngineProbe = null;

/**
 * 这一页「翻译此页」走 AI 能不能发（EngineStatus.aiReady）。有页面的答复听页面的；
 * 没有（还没探到，或这一页没有内容脚本）就问 SW —— 不带站点规则，因为没有页面。
 */
async function pageAiReady(probe) {
  if (probe) return EngineStatus.aiReady(probe);
  const reply = await chrome.runtime.sendMessage({ type: 'AI_PROFILES_READY', feature: 'page' });
  if (!reply || reply.error) throw new Error(`AI_PROFILES_READY: ${reply ? reply.error : 'no reply'}`);
  return EngineStatus.aiReady(null, reply.ready);
}

/**
 * 这一页走 Blab 时账户的样子（describeEngineStatus 的 blab 参数），底栏的点按它着色。
 * 别的引擎不问（undefined），省一次账户请求。
 * - access：Engines.blabAccess。服务端说 token 不认（unauthorized，比如过期）等于
 *   没登录；别的失败（网络、服务出错）答不上来是 null —— 没说能用，点就不绿。
 * - dailyLimit：今日额度用完了没有（D-497 F1）。billing/me 的 used >= limit 是一个
 *   答案，SW 记着的 daily_limit 闩是另一个（billing/me 的 used 可能落后于刚用掉
 *   最后一点的那次请求），哪个说是都算。
 */
async function pageBlab(settings, probe) {
  if (EngineStatus.selectedEngine(settings, probe) !== 'blab') return undefined;
  const [reply, latch] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'COMIC_ACCOUNT' }),
    chrome.runtime.sendMessage({ type: 'BLAB_DAILY_LIMIT' }),
  ]);
  // 闩在 SW 内存里，问它不会因账户或网络失败；答不上来是缺陷，抛。
  if (!latch || !latch.ok) throw new Error(`BLAB_DAILY_LIMIT: ${latch && latch.error ? latch.error.message : 'no reply'}`);
  if (reply && reply.ok) {
    return {
      access: Engines.blabAccess(reply.data),
      dailyLimit: latch.data.held || Engines.blabAllowanceSpent(reply.data),
    };
  }
  const code = reply && reply.error ? reply.error.code : 'no reply';
  if (code === 'unauthorized') return { access: Engines.BLAB_ACCESS.SIGNED_OUT, dailyLimit: latch.data.held };
  console.warn('Blab Translation: reading the account for the engine status failed (%s)', code);
  return { access: null, dailyLimit: latch.data.held };
}

let pageQueryGeneration = 0;

function newPageQuery() {
  pageQueryGeneration += 1;
  return pageQueryGeneration;
}

function pageQueryCurrent(query) {
  return query === pageQueryGeneration;
}

async function refreshEngineStatus(settings) {
  const query = newPageQuery();
  // 总是问页面：站点规则可能把这一页的引擎钉成了和设置不同的那个。
  let reply = await probeActiveTabEngine();
  if (!pageQueryCurrent(query)) return false;
  if (reply === null) {
    // 没有内容脚本，哪个引擎都跑不了：先说这一页，不说引擎。
    const reason = await activeTabAbsentReason();
    if (!pageQueryCurrent(query)) return false;
    setPageReach(reason);
    if (reason !== 'notInjected') return true;
    // 「还没注入」也可能只是还没来得及：这一页还在加载，或刚加载完、内容脚本还在
    // 读设置。等它一会儿，来了就照常往下画。
    reply = await awaitContentScript();
    if (!pageQueryCurrent(query)) return false;
    if (reply === null) return true;
    // 页面那几行也只有内容脚本答得上来：它来了，就照它重画。
    await refreshPageRows();
    if (!pageQueryCurrent(query)) return false;
  }
  setPageReach('');
  const probe = reply === PROBE_TIMED_OUT ? EngineStatus.UNKNOWN_PROBE : reply;
  lastEngineProbe = probe;
  const [aiIsReady, blab] = await Promise.all([pageAiReady(probe), pageBlab(settings, probe)]);
  if (!pageQueryCurrent(query)) return false;
  renderStatus(EngineStatus.describeEngineStatus(settings, probe, aiIsReady, blab));
  return true;
}

// 当前标签页为什么没有内容脚本（EngineStatus.absentPageReason）；有内容脚本或还没
// 探到时是 ''。只有 setPageReach 写它。「翻译此页」读它：这一页没人接，点下去只会
// 再说一遍这句话。
let absentPage = '';

async function activeTabAbsentReason() {
  const tab = await activeTab();
  return EngineStatus.absentPageReason(tab && tab.url,
    await chrome.extension.isAllowedFileSchemeAccess());
}

// 内容脚本还没来得及答的那一小段：这一页加载完（至多 TAB_LOAD_DEADLINE_MS），再每
// CONTENT_RETRY_MS 问一次、至多 CONTENT_RETRIES 次。一直没人答是 null。
const TAB_LOAD_DEADLINE_MS = 10000;
const CONTENT_RETRY_MS = 250;
const CONTENT_RETRIES = 8;

async function awaitContentScript() {
  const tab = await activeTab();
  if (tab && tab.status === 'loading') await tabLoaded(tab.id);
  for (let attempt = 0; attempt < CONTENT_RETRIES; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, CONTENT_RETRY_MS));
    const reply = await probeActiveTabEngine();
    if (reply !== null) return reply;
  }
  return null;
}

// 等这个标签页的 status 到 complete。过了 TAB_LOAD_DEADLINE_MS 也放行（一直转圈的页面、
// 被用户取消的 beforeunload）：调用方接着去问内容脚本，问不到自会说。标签页被关掉是
// 失败，抛。
function tabLoaded(tabId) {
  return new Promise((resolve, reject) => {
    const done = (settle) => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      settle();
    };
    const onUpdated = (id, change) => {
      if (id === tabId && change.status === 'complete') done(resolve);
    };
    const onRemoved = (id) => {
      if (id === tabId) done(() => reject(new Error('the tab closed while loading')));
    };
    const timer = setTimeout(() => done(resolve), TAB_LOAD_DEADLINE_MS);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

// 这一页有没有人接，和随之而来的「重载」按钮。reason 为 '' 时页面答了话，底栏留给
// 引擎状态（调用方接着画）；否则底栏说这一页。
function setPageReach(reason) {
  absentPage = reason;
  elements.reloadPage.hidden = reason !== 'notInjected';
  if (reason) renderStatus(EngineStatus.describeAbsentPage(reason));
}

/**
 * 「重载」：装扩展之前就开着的标签页，重载一次内容脚本就在了。等这一页加载完再把
 * popup 整个重问一遍 —— 站点行、暂停行、引擎状态都是只有内容脚本答得上来的。
 * 重载完还是没人接，就不是「还没注入」了：这一页 Blab 跑不了。
 */
async function reloadActiveTab() {
  newPageQuery();
  elements.reloadPage.disabled = true;
  try {
    const tab = await activeTab();
    const loaded = tabLoaded(tab.id);
    await chrome.tabs.reload(tab.id);
    await loaded;
    await checkStatus();
    if (absentPage) setPageReach('unsupported');
  } catch (error) {
    console.error('Blab Translation: reloading the page failed', error);
    showStatus('translationFailed', false);
  } finally {
    elements.reloadPage.disabled = false;
  }
}

function renderStatus(status) {
  const detail = status.detailKey ? t(status.detailKey) : '';
  const text = detail ? `${t(status.key)} · ${detail}` : t(status.key);
  elements.statusText.textContent = text;
  // 底栏一行放不下就截断，完整的话留在 title 里。
  elements.statusText.title = text;
  document.body.classList.toggle('status-error', !status.ok);
}

/**
 * 底栏那一行只有这一个写入口。
 *
 * 文字和那颗状态点是一对：以前 translationFailed 只改文字，点还是绿的，
 * 而 status-error 只加不减，一次失败能把它红到 popup 关掉为止。让它们分开
 * 各写各的，迟早再错一次。
 */
function showStatus(key, ok = true) {
  renderStatus({ key, detailKey: '', ok });
}

/**
 * 「翻译此页」那一行按下去之前，唯一还要拦一次的事：AI 那一路没配好（没有选中的
 * 配置档，或档缺 Key —— 本地模型不要 Key，由 SW 按 APICompat 判）。
 *
 * 内置引擎（默认）不需要 key，所以这道门只对 'ai' 开 —— 按 apiKey 一刀切会把
 * 新用户挡在主操作外面（PR #26 的评审）。过了这道门，动作本身交给页面：
 * 「有译文就收起来，没有就译」这条规则只能有一个地方说了算，那就是页面。
 *
 * 门也只对「真要开译」的那一下开。按钮上写着「收起译文」的那一下是纯 DOM，一
 * 个请求都不发，拿 key 去拦它，点下去弹出的是设置页、而译文还在原地：用内置引
 * 擎译完、事后把引擎换成自定义的人，从此连自己那一页都收不起来。反过来，译文
 * 藏着的那一下**不是**纯 DOM —— 它会顺带补上新长出来的块，那些块要花钱，门得
 * 拦得住。这一问只有 translatesText() 一个出处。
 */
async function translateCurrentPage() {
  try {
    const settings = await chrome.storage.sync.get(defaultSettings);
    // popup 打开时这一页没人接：先再问一次（这期间它可能已经加载完了），仍没人接就
    // 只说这一页，不去拦 key、不开设置页。
    if (absentPage) {
      if (!(await refreshEngineStatus(settings)) || absentPage) return;
    }
    const engine = EngineStatus.selectedEngine(settings, lastEngineProbe);
    if (translatesText() && engine === 'ai' && !(await pageAiReady(lastEngineProbe))) {
      showStatus('configureApiKeyFirst', false);
      chrome.runtime.openOptionsPage();
      return;
    }
    await togglePageTranslation();
  } catch (error) {
    console.error('Failed to translate page:', error);
    showStatus('translationFailed', false);
  }
}

// Open settings page
function openSettings() {
  chrome.runtime.openOptionsPage();
  window.close();
}

// Setup event listeners
function setupEventListeners() {
  elements.translatePage.addEventListener('click', translateCurrentPage);
  elements.toggleGlobalAuto.addEventListener('click', toggleGlobalAuto);
  watchGlobalAuto();
  elements.toggleSiteAuto.addEventListener('click', toggleSiteAuto);
  elements.stopSiteAuto.addEventListener('click', stopSiteAuto);
  elements.togglePagePause.addEventListener('click', togglePagePause);
  elements.pickSiteRegion.addEventListener('click', openRulePicker);
  elements.openSettings.addEventListener('click', openSettings);
  elements.setShortcut.addEventListener('click', openShortcutSettings);
  elements.reloadPage.addEventListener('click', reloadActiveTab);
  elements.comicTranslatePage.addEventListener('click', () => onComicPageAction('translate'));
  elements.comicColorizePage.addEventListener('click', () => onComicPageAction('colorize'));
}
