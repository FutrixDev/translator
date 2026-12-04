// Blab Translation Content Script Translation Engine
//
// 两条翻译后端，一个统一入口：
//
//   ctx.requestTranslation(message)  ——  与 chrome.runtime.sendMessage 同形，响应多盖一个 engine
//
// 它是两步：ctx.withPromptAddenda 按**这个文档**的地址给请求盖一次语域，
// ctx.sendTranslation 把盖好的请求送出（选后端、回落、预算闸都在这一步）。
// 带缓存的入口 ctx.requestTranslationCached 也是这两步，送出那一步是
// ctx.sendTranslationCached（content/content-translation-cache.js）。子 frame 只覆写
// 两个送出步（content/frames/child.js 改成交给顶层），顶层的中继直接调送出步，所以
// 语域是发起请求的那个 frame 的，一路不被重算。词表、领域、上下文在执行请求的那一
// 帧（顶层）由 sendToModel 并进同一个 addenda 对象，不覆盖语域（D-382）。
//
// 默认走浏览器内置的 Translator API（Chrome 138+，端上 NMT，零网络、零费用）；
// 内置这条路走不通时，再回落到 background service worker 里的自定义 AI 接口。
//
// 为什么内置引擎必须放在 content script：Translator 的 WebIDL 标注是
// [Exposed=Window, SecureContext]，MV3 的 background 是 service worker，
// 拿不到这个接口。所以整条内置链路只能在 content script 里跑，
// background 那条 AI 老路原样保留，一行没动。
//
// 引擎是一族经典脚本，共用一个架子 `ctx.engine`：
//
//   content/engine/languages.js   语言码、引擎认哪些语言、源语言探测（整页/单段/输入框）
//   content/engine/watchdog.js    进 Translator API 的每一次调用都要有的那条死线
//   content/engine/probe.js       ctx.builtinTranslator 对外面与 popup 的状态探测（排在入口之后）
//   这一份（入口）                选哪条后端、内置翻译本身、回落与预算闸、对外接口
//
// 跨文件的名字一律写成 `eng.foo`、调用时才取，所以这一族谁先装都行。
(function() {
  'use strict';

  // 设置页也加载这个文件，用来查语言包状态、按钮触发首次下载（那里有真实用户手势）。
  // 设置页没有 content script 那套 ctx，所以这里自己兜一个空壳：
  // 只有 ctx.builtinTranslator 那部分会被设置页用到。
  // dormant frame（见 shared/frame-eligibility.js）里连空壳也不兜：兜了，后面每个
  // 模块的 `if (!ctx) return;` 就拦不住了。设置页没有 FrameEligibility，照旧兜。
  if (globalThis.FrameEligibility && !globalThis.FrameEligibility.shouldActivate()) return;
  const ctx = window.AI_TRANSLATOR_CONTENT || (window.AI_TRANSLATOR_CONTENT = {});
  const settings = ctx.settings || (ctx.settings = {});
  const eng = (ctx.engine = ctx.engine || {});

  // ==================== 环境探测 ====================

  // isSecureContext 这一条是真会命中的：http:// 页面上 content script 继承文档的
  // 非安全上下文，Translator 直接不存在。这类页面静默回落到 AI 接口。
  function hasTranslatorApi() {
    return typeof self !== 'undefined'
      && typeof self.Translator !== 'undefined'
      && typeof self.Translator.create === 'function';
  }

  function isBuiltinSupported() {
    return hasTranslatorApi() && self.isSecureContext === true;
  }

  // 用不了内置引擎时，用户该听到的是原因，不是一句“不可用”。版本是唯一能独立
  // 知道的事实：Translator 是 SecureContext 接口，http:// 页面上它本来就不存在，
  // 光看“在不在”分不出“浏览器太旧”和“这页是 http”。
  //
  // 降级 UA 之后 userAgentData 只在安全上下文里有，所以 UA 字符串那条回落不是
  // 多余的——http:// 页面恰好只剩它。
  function chromeMajorVersion() {
    const nav = typeof navigator !== 'undefined' ? navigator : null;
    if (!nav) return 0;
    const brands = (nav.userAgentData && nav.userAgentData.brands) || [];
    for (const entry of brands) {
      // brands 里混着一条随机的 GREASE 品牌，只认这两个真名。
      if (entry && (entry.brand === 'Google Chrome' || entry.brand === 'Chromium')) {
        const major = parseInt(entry.version, 10);
        if (major > 0) return major;
      }
    }
    const match = /Chrom(?:e|ium)\/(\d+)/.exec(nav.userAgent || '');
    return match ? parseInt(match[1], 10) : 0;
  }

  function builtinUnsupportedReason() {
    return globalThis.EngineStatus.builtinUnsupportedReason({
      secureContext: typeof self !== 'undefined' && self.isSecureContext === true,
      hasTranslator: hasTranslatorApi(),
      chromeMajor: chromeMajorVersion()
    });
  }

  /**
   * 选的是内置引擎吗。`auto` 为真时问的是自动模式那一边。
   *
   * 自动模式有**自己的**引擎设置（PRD FR-9 的 `autoTranslateEngine`，默认
   * `builtin`），手动那一边选了什么与它无关。这不是一条可以省的分支：「自动翻译
   * 默认开着」能成立的全部底气就是它默认免费，而把两边合成一个问题的后果是，一
   * 个为了划词翻译把引擎切到 AI 的用户，从此每一个页面的自动翻译都被费用闸整个
   * 拦掉 —— 满屏原文，没有任何解释。
   *
   * 设置缺失时按 builtin 处理：内置是默认引擎，只有用户显式选了 'ai' 或 'blab' 才发给模型。
   *
   * 本站的用户规则钉了引擎（siteEngine）就先听它的，两半答同一个值（P1-B）。钉住
   * 落在谓词这一层：费用闸、持久缓存、批次并发、popup 的探测都由这几个谓词拼出来，
   * 只要它们答对，请求走哪条路和它们说走哪条路就是同一句话。
   */
  function isBuiltinSelected(auto) {
    return selectedEngine(auto) === 'builtin';
  }

  /**
   * 选的是哪个引擎：'builtin' | 'ai' | 'blab'（shared/engines.js，D-479）。本站规则
   * 钉了就是它，否则是那一边的设置；设置里不是引擎的值（缺失）按 builtin 读。
   * 以前这里问的是「是不是 'ai'」，第三个值 'blab' 因此被当成了内置引擎。
   */
  function selectedEngine(auto) {
    const site = siteEngine();
    if (site) return site;
    return globalThis.Engines.normalizeEngine(auto ? settings.autoTranslateEngine : settings.translationEngine);
  }

  // 本站规则钉住的引擎：'builtin' | 'ai' | 'blab' | null。设置页也加载引擎这一族，那里没有站点。
  function siteEngine() {
    return ctx.customRules ? ctx.customRules.engineOverride() : null;
  }

  function shouldUseBuiltin(auto) {
    return isBuiltinSelected(auto) && isBuiltinSupported();
  }

  // ==================== 错误分级 ====================

  // 引擎级失败（整条内置链路用不了）与单条失败（这一段没译好）要分开处理：
  // 前者应当整批放弃、回落 AI；后者只能丢掉这一段，不能让一段拖垮整页。
  const ENGINE_REASONS = {
    UNSUPPORTED_ENV: 'unsupportedEnv',
    UNSUPPORTED_PAIR: 'unsupportedPair',
    NEEDS_DOWNLOAD: 'needsDownload',
    CREATE_FAILED: 'createFailed',
    // 内置 API 卡住了（见 content/engine/watchdog.js）。对用户来说和“暂时用不了”是一回事，
    // engineErrorMessage 的 default 分支就是它的文案；单独列一档是为了让日志和
    // 回落决策能把“报错了”和“没反应”分开。
    TIMED_OUT: 'timedOut',
    // 问 availability() 本身就抛了（不是超时）。问不出答案不等于这一对不支持。
    PROBE_FAILED: 'probeFailed',
    // 整批每一段都没译出来，原因不是语言对：cause 是第一段的真实错误。
    ALL_SEGMENTS_FAILED: 'allSegmentsFailed',
    LOST_KEPT_PARTS: 'lostKeptParts'
  };

  // cause 留住真实错误：reason 是给用户看的那一档，cause 是给日志看的那一句。
  class EngineUnavailableError extends Error {
    constructor(reason, { cause } = {}) {
      super(`builtin translator unavailable: ${reason}`, { cause });
      this.name = 'EngineUnavailableError';
      this.reason = reason;
    }
  }

  // 内置引擎把占位符吞了、拆了或翻掉了。`lost` 是原文里有、译文里没有的编号
  // （字符串）：词表的占位保护（content/engine/glossary.js 的 withGlossary）按它
  // 分辨丢的是不是自己的；只丢了数学占位符的，照旧算这一段没译成。
  class PlaceholderLossError extends Error {
    constructor(lost) {
      super('builtin translator dropped placeholders');
      this.name = 'PlaceholderLossError';
      this.lost = lost;
    }
  }
  eng.PlaceholderLossError = PlaceholderLossError;

  // ==================== Translator 实例 ====================

  // 缓存的是 Promise 而不是实例：整页翻译会在同一瞬间发起几十个块，
  // 缓存实例的话它们会各自 create 一遍，而 create() 是这套 API 里最贵的一步。
  const translators = new Map();

  function instanceKey(src, tgt) {
    return `${src}>${tgt}`;
  }

  // 三处都要问可用性（翻译前、预取、设置页探测），走同一个入口，
  // 免得有一处漏了超时又能一直挂着。
  function probeAvailability(src, tgt) {
    return eng.stallWatchdog(eng.TIMEOUTS.AVAILABILITY, 'availability').guard(
      () => self.Translator.availability({ sourceLanguage: src, targetLanguage: tgt })
    );
  }

  function getTranslator(src, tgt, allowDownload, onProgress) {
    const key = instanceKey(src, tgt);
    const cached = translators.get(key);
    if (cached) return cached;

    // 有下载才有 downloadprogress 可看；语言包已就绪时 create() 只是建个会话，
    // 是本地操作，给一个固定的短上限就够。
    const watchdog = eng.stallWatchdog(allowDownload ? eng.TIMEOUTS.DOWNLOAD_START : eng.TIMEOUTS.CREATE, 'create');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;

    const options = { sourceLanguage: src, targetLanguage: tgt };
    if (controller) options.signal = controller.signal;
    if (allowDownload) {
      options.monitor = (monitor) => {
        monitor.addEventListener('downloadprogress', (event) => {
          // 有动静了：死线往后推，并且从这里开始用宽窗口。
          watchdog.bump(eng.TIMEOUTS.DOWNLOAD_STALL);
          const loaded = typeof event.loaded === 'number' ? event.loaded : 0;
          const handler = onProgress || ctx.onBuiltinDownloadProgress;
          if (typeof handler === 'function') handler(loaded, src, tgt);
        });
      };
    }

    const pending = watchdog.guard(() => self.Translator.create(options)).then(
      (translator) => {
        if (allowDownload) notifyDownloadEnded();
        return translator;
      },
      (error) => {
        // 失败不留缓存，否则整页翻译会一直复用同一个坏 Promise，
        // 用户改完设置重试也还是同一个错误。
        translators.delete(key);
        // 卡住的下载不会自己好，别让浏览器还挂着它。
        if (error instanceof eng.TimeoutError && controller) {
          try { controller.abort(error); } catch (abortError) { /* 已经结束了 */ }
        }
        if (allowDownload) notifyDownloadEnded();
        throw error;
      }
    );

    translators.set(key, pending);
    return pending;
  }

  // 下载这一程结束了（下完、失败、或者卡住被放弃）。进度条上这时可能正写着
  // “正在下载语言包 30%”，回落到 AI 之后那行字会一直留在那儿骗人，所以要把
  // 进度条交还给翻译进度。设置页有自己的状态行，不挂这个钩子。
  function notifyDownloadEnded() {
    if (typeof ctx.onBuiltinDownloadEnded !== 'function') return;
    try { ctx.onBuiltinDownloadEnded(); } catch (error) { /* 页面已经走了 */ }
  }

  // 卡住的会话不会自己缓过来，留在缓存里只会让后面每一段再等一次超时。
  function dropTranslator(src, tgt) {
    const key = instanceKey(src, tgt);
    const pending = translators.get(key);
    if (!pending) return;
    translators.delete(key);
    pending.then((translator) => {
      try { translator.destroy(); } catch (error) { /* 已销毁或页面正在卸载 */ }
    }, () => {});
  }

  function destroyAll() {
    translators.forEach((pending) => {
      pending.then((translator) => {
        try { translator.destroy(); } catch (error) { /* 已销毁或页面正在卸载 */ }
      }, () => {});
    });
    translators.clear();
  }

  // ==================== 数学占位符 ====================

  // 内置的是 NMT 模型，不像 LLM 那样会遵守“把 {{1}} 原样保留”这种指令，
  // 它可能把占位符拆开、翻掉或整个吞掉。而 restoreMathElements 对缺失的占位符
  // 是静默跳过的——公式会从页面上凭空消失，且不报任何错。
  // 所以这里宁可判本段翻译失败让原文留着，也不返回一个会吞掉公式的译文。
  // 掉了一边花括号的（`{1}}`、`{{1}`、`{1}`）不算丢：判之前先由
  // TextMarkers.repairPlaceholders 补回，见那边的实测说明。
  function keepsPlaceholders(source, translated) {
    const before = globalThis.TextMarkers.placeholderIds(source);
    if (before.size === 0) return true;
    const after = globalThis.TextMarkers.placeholderIds(translated);
    if (before.size !== after.size) return false;
    for (const id of before) {
      if (!after.has(id)) return false;
    }
    return true;
  }

  function lostPlaceholders(source, translated) {
    const after = globalThis.TextMarkers.placeholderIds(translated);
    return Array.from(globalThis.TextMarkers.placeholderIds(source)).filter((id) => !after.has(id));
  }

  // ==================== 翻译 ====================

  const QUOTA_FALLBACK_CHARS = 1200;

  function isQuotaError(error) {
    if (!error) return false;
    if (error.name === 'QuotaExceededError') return true;
    return /quota|too (long|large)|exceed/i.test(String(error.message || ''));
  }

  function isActivationError(error) {
    if (!error) return false;
    if (error.name === 'NotAllowedError') return true;
    return /user (activation|gesture)/i.test(String(error.message || ''));
  }

  function splitForQuota(text) {
    // 复用整页翻译那套切块器：它保证不会把 {{n}} 占位符从中间切开。
    if (typeof ctx.splitTextIntoChunks === 'function') {
      const chunks = ctx.splitTextIntoChunks(text, QUOTA_FALLBACK_CHARS);
      if (chunks.length > 0) return chunks;
    }
    // 设置页没有整页切块器：定长切，但切点落在占位符里就退到它前面。
    const chunks = [];
    let rest = text;
    while (rest.length > QUOTA_FALLBACK_CHARS) {
      const at = globalThis.TextMarkers.splitSafe(rest, QUOTA_FALLBACK_CHARS);
      const cut = at > 0 ? at : QUOTA_FALLBACK_CHARS;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    if (rest) chunks.push(rest);
    return chunks;
  }

  function translateOnce(translator, text) {
    return eng.stallWatchdog(eng.TIMEOUTS.TRANSLATE, 'translate').guard(() => translator.translate(text));
  }

  async function runTranslate(translator, text) {
    // 先整段送：NMT 同样吃句子边界和上下文，切得越碎译文越差，
    // 所以只有真的撞到配额上限才退化成分段。
    try {
      return await translateOnce(translator, text);
    } catch (error) {
      if (!isQuotaError(error)) throw error;
    }

    const chunks = splitForQuota(text);
    const parts = [];
    for (const chunk of chunks) {
      parts.push(await translateOnce(translator, chunk));
    }
    return parts.join('');
  }

  /**
   * 用内置引擎翻译一段文本。
   *
   * 抛 EngineUnavailableError 表示整条内置链路当前不可用（应整批放弃并回落 AI）；
   * 其它异常表示这一段没译成（只丢这一段）。
   *
   * `options.detectText`：源语言按它判，不按送去翻译的文字判 —— 词表把命中的词条
   * 换成占位符以后，短文本可能一个字母都不剩。
   */
  async function translateWithBuiltin(text, targetLang, options = {}) {
    if (!isBuiltinSupported()) {
      throw new EngineUnavailableError(ENGINE_REASONS.UNSUPPORTED_ENV);
    }

    const source = String(text == null ? '' : text);
    if (!source.trim()) return source;

    const tgt = eng.toApiLang(targetLang);
    const src = await eng.resolveSourceLang(options.detectText || source, options.sourceLang, options.standaloneText, options.pageSourceLang);

    if (!src || !tgt) throw new EngineUnavailableError(ENGINE_REASONS.UNSUPPORTED_PAIR);
    // 同语言不需要翻译。原样返回，与 AI 那条路“已是目标语言则原样返回”的约定一致。
    if (src === tgt) return source;
    if (!eng.supportsLang(src) || !eng.supportsLang(tgt)) {
      throw new EngineUnavailableError(ENGINE_REASONS.UNSUPPORTED_PAIR);
    }

    // 已经建好实例的语言对不必再问 availability：能建出来本身就说明可用。
    // 整页翻译对同一语言对会发起成百上千次调用，每次都问一遍纯属浪费往返。
    let needsDownload = false;
    if (!translators.has(instanceKey(src, tgt))) {
      let status;
      try {
        status = await probeAvailability(src, tgt);
      } catch (error) {
        // 问都问不出来，那不是这个语言对的问题：判成 UNSUPPORTED_PAIR 的话，
        // 批量里每一段都会再问一次、再等一次超时。
        if (error instanceof eng.TimeoutError) throw new EngineUnavailableError(ENGINE_REASONS.TIMED_OUT);
        throw new EngineUnavailableError(ENGINE_REASONS.PROBE_FAILED, { cause: error });
      }
      if (status === 'unavailable') {
        throw new EngineUnavailableError(ENGINE_REASONS.UNSUPPORTED_PAIR);
      }

      // 语言包是几十 MB 级别的下载，且 create() 触发下载要求 user activation。
      // 悬停这种“鼠标扫过就翻”的场景不该卡在下载上，也基本不带 activation，
      // 所以只有在确有用户手势时才允许触发下载，否则报 needsDownload 走回落，
      // 由设置页那个带进度条的按钮来做正经的首次下载。
      needsDownload = status !== 'available';
      if (needsDownload) {
        const allowDownload = options.allowDownload === true
          || (options.allowDownload !== false && !!navigator.userActivation?.isActive);
        if (!allowDownload) {
          // 这一页确实要这个包、这个包确实不在本地 —— 比加载时那次探测更硬的证据，
          // 且 src/tgt 现成。挂上预取，用户下一次点击就把它取回来。
          // 不排除 iframe：iframe 里的点击落在 iframe 自己的 window 上，顶层那份
          // 监听收不到；这条路不用探测，多挂一份不花任何往返。
          if (ctx.armLanguagePackPrefetch) ctx.armLanguagePackPrefetch(src, tgt);
          throw new EngineUnavailableError(ENGINE_REASONS.NEEDS_DOWNLOAD);
        }
      }
    }

    let translator;
    try {
      translator = await getTranslator(src, tgt, needsDownload);
    } catch (error) {
      if (isActivationError(error)) {
        // 手势过期了（activation 只有几秒，前面那几次 IPC 就能耗掉）。同上：挂预取。
        if (ctx.armLanguagePackPrefetch) ctx.armLanguagePackPrefetch(src, tgt);
        throw new EngineUnavailableError(ENGINE_REASONS.NEEDS_DOWNLOAD);
      }
      if (error instanceof eng.TimeoutError) {
        throw new EngineUnavailableError(ENGINE_REASONS.TIMED_OUT);
      }
      throw new EngineUnavailableError(ENGINE_REASONS.CREATE_FAILED);
    }

    let translated;
    try {
      translated = await runTranslate(translator, source);
    } catch (error) {
      // 会话卡住是整条链路的事，不是这一段的事：扔掉它，让整批回落 AI，
      // 否则后面每一段都会在同一个坏会话上再耗一次超时。
      if (error instanceof eng.TimeoutError) {
        dropTranslator(src, tgt);
        throw new EngineUnavailableError(ENGINE_REASONS.TIMED_OUT);
      }
      throw error;
    }
    if (typeof translated !== 'string' || !translated.trim()) {
      throw new Error('builtin translator returned empty result');
    }
    translated = globalThis.TextMarkers.repairPlaceholders(source, translated);
    if (!keepsPlaceholders(source, translated)) {
      throw new PlaceholderLossError(lostPlaceholders(source, translated));
    }
    return translated;
  }

  // ==================== AI 回落判定 ====================

  // 内置引擎顶不住时要不要回落到用户自己的接口，取决于这个功能有没有一档能用的
  // AI 配置（ctx.aiProfiles.ready，content/content-ai-profiles.js）。没有却回落过去，
  // 用户只会收到一句「未配置」—— 而真正的原因是「这个语言对内置引擎不支持」或
  // 「语言包还没下」。

  // 选内置引擎就是选了“零费用”。内置这条路走不通时悄悄改走用户自己的接口，
  // 花的是他的钱，而他从没同意过这件事——所以回退默认关闭，开了才回退。
  //
  // 同步的那一半单独导出（fallbackAllowed）：字幕判「免费」要问它。站点钉住的
  // 引擎永不回退 —— 规则说的就是「这个站用这个引擎」。
  function fallbackAllowed() {
    return !siteEngine() && settings.engineFallback === 'allow-ai';
  }

  async function canFallBackToAI(feature) {
    if (!fallbackAllowed()) return false;
    await ctx.aiProfiles.whenReady();
    return ctx.aiProfiles.ready(feature);
  }

  /**
   * 这一刻，一次翻译请求实际会走到哪里：`'builtin'` | `'ai'` | `'blab'` | `'none'`。
   * `{ auto: true }` 问的是自动模式那一边（它有自己的引擎设置，见
   * isBuiltinSelected）。
   *
   * 三个谓词（isBuiltinSelected / isBuiltinSupported / canFallBackToAI）拼出来的
   * 那句话，调度层要问、而它一个都不该自己重算 —— 重算就是第二个答案，而两个
   * 答案迟早会在某个 http:// 页面上分叉。
   *
   * `'none'` 是 FR-9.1 的那一格：选了「仅本地引擎」，而这一页给不出内置引擎。
   * 对自动模式它意味着**这一页不自动翻**，不是「试试看再说」—— 试的结果是三次
   * 批次失败之后一句「翻译失败」，而真实情况是用户自己选的。
   *
   * 说的是「会走到哪」，不是「一定走到那」：判 'builtin' 之后，某一批仍可能在
   * 内置引擎上失败并按 engineFallback 回落到 AI。那一下花的钱由下面
   * requestTranslation 末尾那道预算闸把关。
   */
  async function effectiveEngine({ auto = false, feature } = {}) {
    if (shouldUseBuiltin(auto)) return 'builtin';
    if (!isBuiltinSelected(auto)) return selectedEngine(auto);
    return (await canFallBackToAI(feature)) ? 'ai' : 'none';
  }

  /**
   * 自动模式要花钱之前的那道闸（PRD FR-9）。
   *
   * 只有零点击的请求经过这里 —— 手动翻译是用户一次一次点出来的，他知道自己
   * 在花钱。零点击的有两条路，两条都记在同一个 autoAiChars 上：
   *
   * - `message.auto`：自动整页翻译。它同时决定走哪个引擎（自动模式那一个）。
   * - `message.unattended`：视频字幕（shared/caption-core.js 的
   *   buildTranslationRequest）。它沿用手动那个引擎 —— 字幕跟着播放头走，
   *   换引擎等于换一种译法 —— 但视频一播，每一句都在花钱，没人一句一句点。
   *   只挡 auto 的时候，一部两小时的电影可以在额度用完之后照样把 AI 花下去。
   *
   * 这里**只问预算**，不再问「自动模式允不允许用 AI」。那个问题上面已经答过
   * 了，而且答得更细：自动模式选的引擎由 isBuiltinSelected(true) 决定，内置顶
   * 不住时能不能改走 AI 由 canFallBackToAI() 决定。能走到这一行的自动请求只有
   * 三种，三种都是用户点过头的 —— 他把自动模式的引擎切成了 AI（要过一道二次确
   * 认），或者他开了「本地不可用时允许用我配置的接口」，或者他给这个站写了一条
   * 引擎为 AI 的站点规则（同样要过二次确认）。在这里再问一遍，就是
   * 同一个问题的第二个答案，而它会把后一种人的回退整个吃掉：内置引擎在 http://
   * 页面上本来就不存在，那正是回退存在的理由。
   *
   * 预算这一问，问和记是同一次操作，走服务工作者那条单写者队列 —— 一轮里八个
   * 批次同时出发，八次各读各的再各记各的，闸门等于不存在。
   *
   * 返回一句给用户看的话表示拒绝，`null` 表示放行。
   */
  async function refuseAutoAiSpend(message) {
    if (!message || !(message.auto || message.unattended)) return null;
    const t = ctx.t || ((key) => key);
    const chars = globalThis.AutoStats.sentChars(
      Array.isArray(message.texts) ? message.texts : message.text,
      message.addenda,
    );
    const verdict = await globalThis.AutoStats.charge(chars, settings.autoAiDailyBudget);
    return verdict.allowed ? null : t('autoBudgetSpent');
  }

  // 真的回退了就留一条痕迹，本页内存里，popup 一问就报出来。
  // 不落存储：这件事是这一页的事，页面走了它就该消失。
  let lastFallback = null;

  function noteFallback(reason) {
    lastFallback = { reason, at: Date.now() };
  }

  // targetLang 是这次请求的目标语言。语言对不行时先分清是不是目标语言本身端上译不了：
  // 是的话点名（78 门里大半只有 AI 能译），否则才是笼统的「这一对不行」（多半是源语言）。
  // 走到这里的都是不能回退 AI 的请求，所以只有 LocalOnly 那一句。
  function engineErrorMessage(reason, targetLang) {
    const t = ctx.t || ((key) => key);
    switch (reason) {
      case ENGINE_REASONS.NEEDS_DOWNLOAD:
        return t('builtinNeedsDownload');
      case ENGINE_REASONS.UNSUPPORTED_PAIR:
        if (targetLang && !eng.supportsTarget(targetLang)) {
          return t('builtinTargetUnsupportedLocalOnly')
            .replace('{lang}', ctx.languageName(targetLang, { inSentence: true }));
        }
        return t('builtinUnsupportedPair');
      case ENGINE_REASONS.UNSUPPORTED_ENV:
        return t('builtinUnsupportedEnv');
      case ENGINE_REASONS.LOST_KEPT_PARTS:
        return t('builtinLostKeptParts');
      default:
        return t('builtinUnavailable');
    }
  }

  // ==================== 统一入口 ====================

  // 内置引擎能处理的请求类型，只此一份：wantsBuiltin 按它分流，handleWithBuiltin
  // 的 case 标签与它相等（单测断言）。设置和站点规则只管这几种；别的类型没指名
  // 引擎就直接走 AI，http 与 https 上行为一致。
  const BUILTIN_TYPES = new Set(['TRANSLATE', 'TRANSLATE_BATCH_FAST']);

  // 每一段都经词表的占位保护（snap 是这一次请求的快照，空快照什么也不做）。
  async function handleWithBuiltin(message, snap) {
    const targetLang = message.targetLang;
    const shared = {
      sourceLang: message.sourceLang,
      allowDownload: message.allowDownload,
      // 输入框的文本是用户自己敲的，与页面无关。见 content/engine/languages.js 的
      // resolveSourceLang。
      standaloneText: message.standaloneText === true,
      // 子 frame 经中继发来的请求自带页面语言（content/frames/child.js）。
      pageSourceLang: message.pageSourceLang
    };

    switch (message.type) {
      case 'TRANSLATE': {
        const translation = await translateGuarded(snap, message.text, targetLang, shared);
        // 内置是纯翻译模型，给不出词典条目：词典模式也只回译文。没有 entry，
        // engine 是 'builtin'，DictEntry.entryFor 据此不画任何词典块。
        return { translation };
      }

      case 'TRANSLATE_BATCH_FAST': {
        const texts = Array.isArray(message.texts) ? message.texts : [];
        // 目标语言不支持是整批（乃至整页）都成立的事实，先判掉整批抛出去，
        // 别让每一段各自撞一次同一堵墙。
        if (!eng.supportsTarget(targetLang)) {
          throw new EngineUnavailableError(ENGINE_REASONS.UNSUPPORTED_PAIR);
        }
        const translations = [];
        // “丢掉这一段”只有在别的段译出来了才说得通。一段没译出来是这一段的问题，
        // 整批一段都没译出来就不是了，那是这条链路在这批文本上根本没工作。
        let attempted = 0;
        let produced = 0;
        const failures = [];
        for (const text of texts) {
          const hasContent = !!String(text == null ? '' : text).trim();
          if (hasContent) attempted += 1;
          try {
            const translated = await translateGuarded(snap, text, targetLang, shared);
            translations.push(translated);
            if (hasContent && translated) produced += 1;
          } catch (error) {
            // 环境不支持 / 语言包没下 / 实例建不出来，这些对每一段都成立，
            // 抛出去让整批回落 AI。而“语言对不支持”此时只可能来自这一段自己的
            // 源语言（目标语言上面已经验过了），那是单段的事，丢它一段就行。
            if (error instanceof EngineUnavailableError
                && error.reason !== ENGINE_REASONS.UNSUPPORTED_PAIR) {
              throw error;
            }
            failures.push(error);
            // 空串而不是原文：上层对 falsy 译文是“跳过、保留原文”，
            // 回填原文反而会被当成一条有效译文插进页面。
            translations.push('');
          }
        }
        // 一批空串在调用方眼里是“翻译成功了，只是每条都没译文”：它保留原文、
        // 不报错，也不会回落 AI——用户配了接口却什么都没发生。抛出去，让上层
        // 按引擎不可用处理（有接口就回落，没接口就把原因说清楚）。
        // 报第一段的真实原因：只有它本来就是「语言对不支持」时才这么说，
        // 否则（空结果、占位符丢失、translate() 抛错……）别冒充成语言对的问题。
        if (attempted > 0 && produced === 0) {
          const [first, ...swallowed] = failures;
          if (first instanceof EngineUnavailableError) {
            warnSegmentsKeptOriginal(failures);
            throw first;
          }
          warnSegmentsKeptOriginal(swallowed);
          const onlyLostKeptParts = failures.length === attempted
            && failures.every((error) => error instanceof PlaceholderLossError);
          if (onlyLostKeptParts) throw first;
          throw new EngineUnavailableError(ENGINE_REASONS.ALL_SEGMENTS_FAILED, { cause: first });
        }
        warnSegmentsKeptOriginal(failures);
        // 逐条翻译，条数天然与输入一致——分隔符那套错位问题在这条路上不存在。
        return { translations };
      }

      default:
        return null;
    }
  }

  function warnSegmentsKeptOriginal(errors) {
    for (const error of errors) console.warn('Blab Translation: builtin segment failed, keeping original', error);
  }

  function translateGuarded(snap, text, targetLang, shared) {
    return eng.glossary.withGlossary(snap, text,
      (guarded, extra) => translateWithBuiltin(guarded, targetLang, { ...shared, ...extra }));
  }

  // 发给模型的一份，响应盖上真正发往的那个模型引擎（'ai' | 'blab'）。预算闸只拦
  // 'ai'：autoAiDailyBudget 管的是用户自己的接口、他自己的钱；Blab 的上限是账户
  // 每天的 token 数（模型商报的用量，D-564），由服务端的 429 daily_limit 把关（D-480）。
  async function sendPart(message, engine) {
    const refusal = engine === 'ai' ? await refuseAutoAiSpend(message) : null;
    if (refusal) return { error: refusal, budgetSpent: true, engine };
    const response = await chrome.runtime.sendMessage(message);
    return response && { ...response, engine };
  }

  // `message` 已去掉 pageContext 与 explainContext（sendToModel 头一行），`original`
  // 还带着它们。
  // compose 出来的词表、领域、上下文**并进**请求已经带着的 addenda：语域是发起请求
  // 的那一帧盖的（ctx.withPromptAddenda），这里是执行请求的那一帧，不重算、不覆盖
  // 它（D-382）。compose 从不产出 register，所以并进去也盖不掉它。
  function withAddenda(message, part, original, current) {
    const addenda = eng.addenda.compose(original, part, current);
    return addenda ? { ...message, addenda: { ...message.addenda, ...addenda } } : message;
  }

  /**
   * 这是**唯一**一个「发给模型」的出口：选了 AI 走到这里，选了内置但这个环境/
   * 这门语言顶不住、而且用户开了回退，也走到这里。自动模式的预算闸因此只能装在
   * 这里 —— 装在调度层只挡得住前一半，运行中那次回落会绕过去。拒绝带上
   * budgetSpent：调用方要分得清「今天的额度花完了」和「这一批出错了」—— 前者要
   * 跟用户说清楚、等明天或等他调额度，后者只是过几秒再试。
   *
   * 三种翻译消息在发起帧盖好的语域之上并进附加说明（词表、领域、页面上下文，
   * content/engine/addenda.js）；
   * 消息上的 `pageContext`（批量页的邻段、解释语境的卡片那一句）和
   * `explainContext` 只用来组装，不随消息发出。批量按 60 条词条上限
   * 切成几份，一份一份依次发、各自过预算闸；任一份失败（有 error，或 translations
   * 不是等长数组）就原样返回那一份的响应，后面的不再发，已发的不退额度；全部成功
   * 按 indices 拼回原顺序。单条（TRANSLATE）只有一份。领域与上下文开关用调用方
   * 交来的那一份（缓存层算键时取的），没交就在这里现取（eng.addenda.settings）。
   *
   * `model` 是这一次请求的模型引擎和它的档（content/engine/model.js 的
   * forRequest，由两个送出口解析）：`resolved` 是 `{profile}` 就把 profileId 盖进每一份
   * 消息，SW 按它取整档（Blab 是固定的那一档）；`{error}`（规则指的档不在了、一档
   * 都没有）到这里才变成给用户看的一句话 —— 走内置引擎的请求从不看它。
   */
  async function sendToModel(original, snap, frozen, model) {
    const { engine, resolved } = model;
    if (resolved.error) {
      console.warn('Blab Translation: sendToModel has no AI profile (%s, profile %s, feature %s)',
        resolved.error, resolved.id || '(none)', original.feature);
      const t = ctx.t || ((key) => key);
      return { error: t(AIProfiles.resolveMessageKey(resolved.error)).replace('{name}', resolved.id || ''), engine };
    }
    const { pageContext: _neighbours, explainContext: _explain, ...unstamped } = original;
    const message = { ...unstamped, profileId: resolved.profile.id };
    if (!BUILTIN_TYPES.has(message.type)) return sendPart(message, engine);
    // 没盖过语域的翻译请求是有人绕过了 ctx.withPromptAddenda：并进一个空对象会让
    // 它悄悄丢掉这一页的语域，所以直接抛。
    if (!('addenda' in message)) {
      throw new Error('sendToModel: this request was never stamped (ctx.withPromptAddenda)');
    }
    const current = frozen || eng.addenda.settings();
    if (message.type === 'TRANSLATE') {
      const [part] = snap.plan([message.text]);
      return sendPart(withAddenda(message, part, original, current), engine);
    }
    const texts = Array.isArray(message.texts) ? message.texts : [];
    const parts = snap.plan(texts);
    if (parts.length === 1) return sendPart(withAddenda(message, parts[0], original, current), engine);
    const translations = new Array(texts.length);
    for (const part of parts) {
      const partTexts = part.indices.map((index) => texts[index]);
      const response = await sendPart(withAddenda({ ...message, texts: partTexts }, part, original, current), engine);
      if (!response || response.error || !Array.isArray(response.translations)
          || response.translations.length !== partTexts.length) {
        return response;
      }
      part.indices.forEach((index, k) => { translations[index] = response.translations[k]; });
    }
    return { translations, engine };
  }

  /**
   * 这一次请求指名的引擎：Engines.ENGINES 之一，没指名是 undefined。只认那几个
   * 值：写错了是调用方的 bug，当成没传就会悄悄按设置走，和用户点的那颗按钮对不上
   * （划词卡片上的「换引擎」）。「指名」只在这一处判定，优先级（wantsBuiltin）、
   * 不回落（requestTranslation）和发给哪个模型引擎（content/engine/model.js）都问它。
   */
  function pinnedEngine(message) {
    const engine = message.engine;
    if (engine !== undefined && !globalThis.Engines.isEngine(engine)) {
      throw new Error(`requestTranslation: unknown engine ${JSON.stringify(engine)}`);
    }
    return engine;
  }

  /**
   * 这一次要不要走内置引擎。优先级：这一次请求指名的 message.engine > 站点覆盖
   * 与设置（都在谓词 isBuiltinSelected 里，站点在前）。显式的一次请求压过任何偏好。
   * 没指名时，内置处理不了的类型（不在 BUILTIN_TYPES 里）直接走 AI。
   */
  function wantsBuiltin(message, auto) {
    const pinned = pinnedEngine(message);
    if (pinned !== undefined) return pinned === 'builtin';
    if (!BUILTIN_TYPES.has(message.type)) return false;
    return isBuiltinSelected(auto);
  }

  /**
   * 给一次请求盖上这个文档的附加说明（R33 A4，形状见 shared/prompt-addenda.js）：
   * 内置站点表给这个地址标的语域。**只带标签，不带域名** —— 模型要知道的是「这是
   * 论坛上的讨论」，不是用户在看哪个站。只盖三种翻译消息，而且**一律盖**：这一页
   * 没有语域也写 `addenda: {}`（R33 D-360 F8）。地址在调用时读，单页应用换了路由，
   * 下一次请求就按新地址盖。
   *
   * 字幕请求盖的是字幕自己的语域，在哪个站都一样，站点表给的那一个让位；谁压过
   * 谁只写在 PromptAddenda.registerFor。
   *
   * 每个请求只盖一次，在发起它的那个 frame 里：已经带着 addenda 的请求再进来，
   * 是有人把「送出」接成了「发起」（中继又过了一遍这里），直接抛。正因为一律盖，
   * 这道守卫在没有语域的站上也生效 —— 以前那里不写字段，盖两次也看不出来。
   * 缓存层（content-translation-cache.js）也调它，键和送出去的是同一个对象。
   */
  ctx.withPromptAddenda = function(message) {
    if ('addenda' in message) {
      throw new Error('withPromptAddenda: this request was already stamped');
    }
    if (!BUILTIN_TYPES.has(message.type)) return message;
    const register = globalThis.PromptAddenda.registerFor(
      message.feature,
      globalThis.SiteRules.register(location.hostname, location.pathname),
    );
    return { ...message, addenda: register ? { register } : {} };
  };

  /**
   * 翻译请求统一入口：按这个文档盖语域，再送出。同形、同返回、同样会抛的异常，
   * 见下面的 ctx.sendTranslation。
   */
  ctx.requestTranslation = async function(message) {
    return ctx.sendTranslation(ctx.withPromptAddenda(message));
  };

  /**
   * 把一个已经盖好语域的请求送出，与 chrome.runtime.sendMessage 同形（同样的入参、
   * 同样的返回），只多一个字段：每个响应都盖上 `engine`（Engines.ENGINES 之一），说这一次是谁译的
   * （出错时说是谁没译成）。调用方不需要知道这次走的是内置还是 AI，但卡片要告诉
   * 用户。
   *
   * `message.engine` 指名了引擎就**不回落**：用户点的就是「用内置」，内置顶不住
   * 就把真实原因给他看，不能换一个引擎、花他的钱把结果递回去（engineFallback 为
   * 'allow-ai' 也一样）；指名 'ai' 就完全跳过内置那一段。指名什么都不持久化。
   *
   * `opts.glossary` 是调用方已经取好的词表快照、`opts.addendaSettings` 是它取好的
   * 领域与上下文开关（eng.addenda.settings()）：缓存层算键前取一次，键和请求出自
   * 同一份（D-384 F1）；`opts.model` 是它解析好的模型引擎和档（eng.model.forRequest，
   * P1-D §3.2，键里的接口地址和模型出自它）。没传就在送出时取。第二个参数只在内容
   * 脚本内部传，不进消息。
   */
  ctx.sendTranslation = async function(message, opts = {}) {
    // 引擎谓词要问本站规则（siteEngine），规则先到再选；词表同样要先到，快照才
    // 是这一页的。设置页也加载这一族，那里两者都没有。
    await Promise.all([
      ctx.customRules && ctx.customRules.whenReady(),
      ctx.glossary && ctx.glossary.whenReady(),
      ctx.aiProfiles && ctx.aiProfiles.whenReady(),
    ]);
    // 指名了不认识的引擎先抛：那是调用方写错了，排在选档之前。
    const pinned = pinnedEngine(message);
    const snap = opts.glossary || await eng.glossary.current(message.targetLang);
    // 选模型引擎和档与取词表快照同一段：没交就在这里现解析（feature 不认识就抛）。
    // 走内置引擎也照样解析，{error} 只在真要发给模型时才用上（sendToModel）。
    const model = opts.model || eng.model.forRequest(message);
    // 自动发来的请求问的是另一张开关（autoTranslateEngine）。同一个函数、两套
    // 选择，是因为调用方只有一个：谁也不该为了「这一次是自动的」另走一条路。
    const auto = !!message.auto;
    const builtin = wantsBuiltin(message, auto);
    // 回落只在没指名引擎时才有：指名了就是这一个引擎的答案，成败都是它的。
    const mayFallBack = async () => pinned === undefined && canFallBackToAI(message.feature);
    if (builtin && !isBuiltinSupported()) {
      // 选的是内置引擎，但这个环境给不了：Chrome 版本过低，或者页面是 http://
      // （content script 继承文档的非安全上下文，Translator 压根不存在）。
      // 用户开了回退就顶上，并留痕；没开就把真实原因说清楚，别让他收到一句
      // 与实际问题无关的“请先配置 API Key”。
      if (!(await mayFallBack())) {
        return { error: engineErrorMessage(ENGINE_REASONS.UNSUPPORTED_ENV), engine: 'builtin' };
      }
      // 环境这条路能问出更细的原因（版本 / http），比笼统的 unsupportedEnv 好。
      noteFallback(builtinUnsupportedReason() || ENGINE_REASONS.UNSUPPORTED_ENV);
    } else if (builtin) {
      let result = null;
      try {
        result = await handleWithBuiltin(message, snap);
      } catch (error) {
        const lostKeptParts = error instanceof PlaceholderLossError;
        const unavailable = error instanceof EngineUnavailableError;
        const reason = lostKeptParts ? ENGINE_REASONS.LOST_KEPT_PARTS
          : unavailable ? error.reason : ENGINE_REASONS.CREATE_FAILED;
        if (lostKeptParts) console.warn('Blab Translation: builtin lost kept parts', error);
        else if (!unavailable) console.warn('Blab Translation: builtin translation failed', error);
        // 带 cause 的是被归了档的真实错误，这里是它停下的地方：回不回落都记一次原错。
        else if (error.cause) console.warn('Blab Translation: builtin unavailable (%s)', reason, error.cause);
        if (!(await mayFallBack())) {
          const failure = { error: engineErrorMessage(reason, message.targetLang), engine: 'builtin' };
          return lostKeptParts ? { ...failure, blockOnly: true } : failure;
        }
        if (unavailable) console.info('Blab Translation: builtin unavailable (%s), falling back to AI', reason);
        noteFallback(reason);
      }
      if (result) return { ...result, engine: 'builtin' };
      // 走到这里而指名了内置，只可能是内置引擎不认识这种请求类型（不是 TRANSLATE /
      // 批量；那种请求一向交给 AI）——指名了内置却发来它，是调用方写错了。
      if (pinned) {
        throw new Error(`requestTranslation: the builtin engine cannot handle ${message.type}`);
      }
    }
    return sendToModel(message, snap, opts.addendaSettings, model);
  };

  /**
   * 卡片上「换引擎」问的：译成 targetLang，三个引擎此刻各能不能用。Blab 那边问账户
   * （billing/me 的 blabTranslation.available，content/engine/model.js）。AI 那边问这个功能
   * 解析出的档（镜像跟着 sync 增量走，设置页刚填好 Key 这里就知道）。内置那边除了环境，还要端上
   * 有这门目标语言：问的是 eng.supportsTarget，和页内语言菜单标「仅 AI」的是同一个
   * 谓词，不然卡片会对一门「仅 AI」的语言提供「改用内置」，点了只换来一句报错。
   */
  ctx.engineChoices = async function(targetLang, feature) {
    await ctx.aiProfiles.whenReady();
    return {
      builtin: isBuiltinSupported() && eng.supportsTarget(targetLang),
      ai: ctx.aiProfiles.ready(feature),
      blab: await eng.model.blabAvailable(),
    };
  };

  // ==================== 对外接口 ====================

  /**
   * 「我们此刻往哪门语言译」。
   *
   * 落笔端把这个答案记进译文的身份里（shared/block-identity.js 的 lang），收集端
   * 拿它去问「挂在这一块上的译文还是这门语言的吗」。两边必须走同一个入口，否则
   * 一边记原样设置、一边记归一化后的写法，每一块都判成陈旧。
   *
   * 归一化过：zh-CN 和 zh 到了引擎那边是同一门语言，用户在设置里换个写法不该把
   * 整页重翻一遍。空（跟随浏览器语言）归一成空串。
   */
  function currentTargetLang() {
    return eng.toApiLang(settings.targetLang) || '';
  }

  ctx.currentTargetLang = currentTargetLang;

  // content/engine/probe.js（ctx.builtinTranslator、popup 的状态探测）要问的引擎内部谓词。
  Object.assign(eng, {
    isBuiltinSupported, isBuiltinSelected, selectedEngine, pinnedEngine, shouldUseBuiltin, builtinUnsupportedReason,
    fallbackAllowed, effectiveEngine, translateWithBuiltin, destroyAll, probeAvailability,
    getTranslator, isActivationError, EngineUnavailableError, ENGINE_REASONS,
    lastFallback: () => lastFallback
  });
})();
