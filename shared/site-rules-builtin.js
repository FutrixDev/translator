// 内置站点规则表 —— 纯数据，一个函数都没有。
//
// 校验和匹配都在 shared/site-rules.js：这里只是它读的那张表。分成两个文件是因为
// 这张表会因为“某站改版了”而经常动，而决策逻辑几乎不动；混在一起，每次调一个
// selector 都要重读一遍决策阶梯。
//
// 两条不会变的约束：
//
//   1. **永远不从远端拉规则，更不下发 JS。** Chrome 的 remote-hosted-code 政策不
//      允许，规则更新就是发一次版。rulesVersion 只是给日志和问题排查用的。
//   2. **不建模现在不需要的字段。** 每站的引擎、每站的延迟、每站要注入的 CSS 都
//      曾经在草稿里出现过；加进来就要一直维护它们，而今天没有任何一条规则需要。
//      register（R33 A4）是后来有了用处才加的：可选，social / forum / news /
//      academic 之一（取值表在 shared/prompt-addenda.js），告诉模型这一页是什么
//      体裁，好让梗和俚语译成目标语言里自然的说法、正式的文字保持正式。只有标签
//      进请求，域名不进。没有明确体裁的站（medium、substack 这类什么都有的平台）
//      不写。
//
// 黑名单的优先级高于用户自己设的“总是翻译”（见 site-rules.js 的决策阶梯）。它防
// 的不是“用户想翻银行页面”，而是“用户在某个域名上点过一次总是翻译，此后我们往
// 别人的邮箱、在线文档编辑器、政务表单里插节点”——那是会出事的地方，不是体验
// 好不好的地方。
//
// 它也不是一份“安全站点清单”：域名列不全，也永远列不全。真正兜底的是默认值
// 本身——decide() 的默认结论是不翻（DEFAULT_OFF），没上过 always 名单的站点不会
// 自己动。
(function (root) {
  'use strict';

  // x.com 与 twitter.com 是同一个站，两条 always 共用这一份。用户名、时间、互动条
  // （回复/转推/喜欢的计数）都不是正文。右栏的新闻、趋势、比分牌照译：新闻标题是
  // 读者要读的字（D-464，推翻 D-429 的整栏挡掉）。比分牌的队名照译；比分这类纯数字、
  // 按钮上的短标签由 content/page/not-prose.js 跳过，译文挤到切字由 fit guard 撤回。
  // 「推荐关注」是 <aside role="complementary">，正文范围本来就跳过它（scope.js 的
  // ALWAYS）：里面只有人名、@ 名和关注按钮，人名不该翻，所以不为它开例外。
  const X_KEEP_ORIGINAL = ['[data-testid="User-Name"] a', 'time', '[role="group"]'];

  root.SiteRulesBuiltin = {
    schemaVersion: 1,
    rulesVersion: '2026-12-04',

    // 匹配的是主机名后缀：'gov' 命中 irs.gov，也命中 www.irs.gov，但不命中
    // gov.uk（它不以 .gov 结尾），所以多部分的公共后缀要单独写一行。
    blocklist: [
      // 政务
      'gov', 'gov.uk', 'gov.cn', 'gov.au', 'gov.in', 'go.jp', 'gouv.fr',
      // 支付与银行（种子，不是全集）
      'paypal.com', 'stripe.com', 'alipay.com',
      'chase.com', 'bankofamerica.com', 'wellsfargo.com',
      'icbc.com.cn', 'ccb.com', 'cmbchina.com',
      // 邮箱
      'mail.google.com', 'outlook.com', 'outlook.live.com', 'outlook.office.com',
      'mail.yahoo.com', 'mail.qq.com', 'mail.163.com',
      // 在线文档编辑器：在别人的编辑器里插节点是灾难
      'docs.google.com', 'notion.so', 'notion.com', 'figma.com', 'overleaf.com',
    ],

    // 每条规则的 keepOriginalSelectors 是「保留原文」（D-315）：命中的块整块不翻；
    // 块内命中的行内元素（作者名、时间戳、票数）按 translate="no" 的占位符原样带回
    // 译文，不从译文里消失。
    rules: [
      {
        // 摘要页结构十年没大改，风险最低，所以拿它做第一个内置 always。
        match: 'arxiv.org/abs/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: ['blockquote.abstract'],
        keepOriginalSelectors: ['.authors', '.dateline', '.submission-history'],
        blockIdAttr: null,
      },
      {
        // 论文的 PDF —— 这张表里第一条 never。另一类是私信路径（x.com 那几条下面）。
        //
        // 它不是「这一页不该翻」，是「这一页不走这条路」：PDF 走的是服务端的
        // 排版任务（background/pdf-jobs.js），按页扣额度，而额度是钱。内置
        // always 的代价不过是在一个没问过用户的页面上插几个节点，这里的代价是
        // 一份**账单**，所以两者不能同一个默认值。
        //
        // 落成 never 而不是「什么都不写」：arxiv.org 的别的路径是 always，
        // 而这一页整页翻译一个字也翻不出来（文档在一个闭合影子 DOM 的外进程
        // <embed> 里，收集层看到的是一个空 body）。never 让状态条的说明行答
        // 「这一页不自动翻译整页文本」（BUILTIN_NEVER），而不是去试一次注定
        // 空手而归的整页翻译。真正能办事的那一条不看这张表：
        // content/content-media-hints.js 在每一份 PDF 上都挂出 offer 提示
        // （「按 Alt+M 翻译这份 PDF」），点了或按了快捷键才发请求。
        //
        // 只写 arxiv：别处的 .pdf 网址同样翻不了整页文本，但它们本来就落在默认
        // 的不翻上，那条提示照样出来，不必为每一个域名各写一行永远写不全的规则。
        match: 'arxiv.org/pdf/*',
        state: 'never',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 全文的 HTML 版，LaTeXML 出的（class 全是 ltx_ 开头）。
        //
        // **ar5iv 不用单开一条**：它的域名是 ar5iv.labs.arxiv.org，以 arxiv.org
        // 结尾，路径也是 /html/<id>，上面这个模式原样命中它。
        //
        // 排除的两块都不是正文，而且是整份文档里最贵的两块：
        //   - .ltx_authors 是姓名、单位、邮箱，外加 \thanks 脚注（"Work performed
        //     while at Google Brain"）——人名翻出来只会让人认不出是谁。
        //   - .ltx_bibliography 动辄几百条，占全文相当一部分字数，而参考文献翻成
        //     中文的结果是**找不到原文**了。读者要拿它去搜论文。
        // 公式和代码清单不在这里：MATH_CONTAINER_SELECTOR 认得 .ltx_Math，
        // collect.js 的代码容器名单认得 ltx_listing 那一族，两者都已经跳过了。
        match: 'arxiv.org/html/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: ['.ltx_authors', '.ltx_bibliography', '.ltx_cite'],
        blockIdAttr: null,
      },
      {
        // 列表页：一屏几十条标题，正是「扫一眼今天有什么」的场景。
        // 结构是 <dl><dt>…</dt><dd><div class="list-title">…；标题本身有直接文本，
        // 通用启发式就当块处理了，所以这里只要把不是正文的三块摘掉：作者名、
        // arXiv 编号（"arXiv:2609.22081 [pdf, html, other]"）、学科分类（分类名后
        // 面跟着 cs.CL 这样的代号，翻了就对不上目录了）。
        // .list-comments（"17 pages, 6 figures"）是人写的，留着。
        match: 'arxiv.org/list/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: ['.list-authors', '.list-identifier', '.list-subjects'],
        blockIdAttr: null,
      },
      {
        // Hugging Face 的 Daily Papers 榜单。
        //
        // 写成两条而不是 `/papers*` 一条，是因为 pathMatches 把 `*` 展开成 `.*`，
        // 不带 `/` 的通配没有段边界：`/papers*` 会连 `/paperswithcode` 这样的
        // 组织主页一起认下来，而内置规则是 always——认错的代价是在一个从没问过
        // 用户的页面上自己动手，还花他的额度。
        //
        // 一条选择器都没有是查过之后的结论，不是没来得及写：这一页的 class 全是
        // Tailwind 那种工具类（flex、text-sm），没有一个能当锚点的语义 class，
        // 标题就是 article h3 a 里的纯文本。拿工具类当选择器，人家调一次样式我们
        // 就悄悄失效。真需要排除时再补，那天它得有个稳定的钩子。
        match: 'huggingface.co/papers',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 单篇的摘要页，外加 /papers/date/<日期> 这种榜单归档。
        match: 'huggingface.co/papers/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'x.com',
        state: 'always',
        register: 'social',
        atomicBlockSelectors: ['[data-testid="tweetText"]'],
        keepOriginalSelectors: X_KEEP_ORIGINAL,
        blockIdAttr: null,
      },
      {
        // 私信（R33 Q1）：整站 always 会把私信也一起翻 —— 零点击就把别人发给他的私信
        // 送去了 AI，而他从没为这一页点过什么。私信不是时间线，是信件；自动翻它和往
        // 他的邮箱里插节点是同一类事，只是这里只拦这几条路径，站点的其余部分照旧。
        //
        // 落成 never，不是「不写」：不写的话最长匹配落回整站那条 always。never 排在
        // 用户规则前面，所以他在 x.com 上写的整站 always 也打不开私信 —— 那条规则说
        // 的是时间线。他自己伸手（「翻译此页」、快捷键）照样翻：手动翻译不问 decide()。
        //
        // 根路径与 `/*` 各一个门牌：pathMatches 把 `*` 展开成 `.*`、没有段边界，
        // `/messages*` 会把 /messagesboard 这样的用户主页一起圈进来（见 huggingface
        // 那两条）。语域照整站的写：这里的字仍是那个站点上的字，手动翻时语气要对。
        // /messages 与 /i/chat 两个私信入口都列上。
        match: ['x.com/messages', 'x.com/messages/*', 'x.com/i/chat', 'x.com/i/chat/*'],
        state: 'never',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'twitter.com',
        state: 'always',
        register: 'social',
        atomicBlockSelectors: ['[data-testid="tweetText"]'],
        keepOriginalSelectors: X_KEEP_ORIGINAL,
        blockIdAttr: null,
      },
      {
        // 私信（R33 Q1）：零点击就把私信发给 AI。理由与写法见 x.com 那条。
        match: ['twitter.com/messages', 'twitter.com/messages/*', 'twitter.com/i/chat', 'twitter.com/i/chat/*'],
        state: 'never',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // old.reddit.com 以 .reddit.com 结尾，这一条已经覆盖它。等它的 selector
        // 真和新版分叉了再给它单开一条——现在写两条一模一样的，只是两份要同时
        // 改的东西。
        // 新版的卡片头（帖子的 credit-bar、评论的 commentMeta）就是旧版的
        // .tagline：作者名、「4 hr. ago」、徽章和「更多」菜单，没有一句要读的话。
        // 它整行只有 <span> 子元素，通则会把它当一个内联块整块翻，实测翻成
        // 「u/xxx • 4 小时。 过去 奖励这个。 帖子…」。
        match: 'reddit.com',
        state: 'always',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [
          '.tagline', '.score', 'time', 'faceplate-timeago',
          '[slot="credit-bar"]', '[slot="commentMeta"]',
        ],
        blockIdAttr: null,
      },
      {
        // 私信与聊天（R33 Q1）：零点击就把私信发给 AI。理由与写法见 x.com 那条。
        // chat.reddit.com 是整个主机都是聊天，不带路径；它比 reddit.com 长，最长匹配
        // 让它赢过整站那条 always。
        match: ['reddit.com/chat', 'reddit.com/chat/*', 'chat.reddit.com'],
        state: 'never',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 结构极简，拿来当回归基线：这里翻不好，通用启发式一定也翻不好。
        match: 'news.ycombinator.com',
        state: 'always',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: ['.subtext', '.rank', '.age'],
        blockIdAttr: null,
      },
      {
        // Lobsters —— 和 HN 同一个场景（一屏几十条标题），排版也同样朴素。
        // .byline 是「via <用户名> 5 小时前 | caches … | 16 comments」，.tags 是
        // 版块代号（privacy、rust、plt）：那些代号同时是站内的筛选链接，翻出来
        // 就和他自己的标签页对不上了。
        match: 'lobste.rs',
        state: 'always',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: ['.byline', '.tags'],
        blockIdAttr: null,
      },
      {
        // bioRxiv 的预印本页，模板是 HighWire（class 全是 highwire- 开头）。
        // 只排两块：作者行（人名 + ORCID 链接文字）和 doi 那一行。
        // 摘要、正文、图注都留着——这一页读者要的就是它们。
        //
        // 故意**不**排 .pane-highwire-article-citation：它是整块引文面板，标题
        // 和摘要都在里面，排掉等于一页什么都不翻。
        match: 'biorxiv.org/content/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: ['.highwire-cite-authors', '.highwire-cite-metadata'],
        blockIdAttr: null,
      },
      {
        // Nature 的文章页。排除的五块和 arxiv/html 那条是同一个道理：人名翻了
        // 认不出是谁，参考文献翻了搜不到原文。
        // .c-article-info-details 是「Nature 卷 625，页 468–475 (2024)」这种
        // 出处行，.c-bibliographic-information 是「Cite this article」那一段。
        match: 'nature.com/articles/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [
          '.c-article-author-list',
          '.c-article-references',
          '.c-bibliographic-information',
          '.c-article-info-details',
          '#author-information-content',
        ],
        blockIdAttr: null,
      },
      {
        // Science 的文章页，模板是 Atypon（class 多是 core- 开头）。
        //
        // 现场挡在 Cloudflare 的 JS 挑战后面，抓不到；下面五个是对着 Wayback
        // 存下的两篇真实文章页查过的（science.adc8714 存于 2025-10-13、
        // science.adc8743 存于 2025-07-21），两篇上每个都在、都只摘掉它该摘的：
        //   - .contributors        标题下那一行作者名，带 ORCID 链接
        //   - .core-self-citation  「SCIENCE 23 Feb 2023 Vol 379, Issue 6634
        //                          pp. 811-814 DOI: …」那种出处行（一页两处）
        //   - .core-authors        「Information & Authors」页签：单位、邮箱、ORCID
        //   - #bibliography        「References and Notes」
        //   - #tab-citations       「Cite as」和被引列表
        // 摘要（#abstract、#editor-abstract）、正文（#bodymatter）、致谢、图注
        // 都不在这五块里面 —— 这一页读者要的就是它们。
        // 顶上那行文章类型（.meta-panel，「REPORT」这种）和投稿日期
        // （.core-history）是人话，留着。
        match: 'science.org/doi/*',
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [
          '.contributors',
          '.core-self-citation',
          '.core-authors',
          '#bibliography',
          '#tab-citations',
        ],
        blockIdAttr: null,
      },
      {
        // Google 学术的结果页。路径写死 /scholar：同一个域名下还有 /citations
        // （作者主页）和 /scholar_lookup 这些，它们不是「扫一眼今天有什么」的
        // 场景，没必要一起认下来。
        //
        // 各国的域名是同一套页面，所以是一条规则、一组门牌（match 可以是数组，
        // 见 site-rules.js 的 rulePatterns）。它们各自直接出结果页、不跳回
        // .com，而 hostMatches 是后缀匹配 —— scholar.google.co.jp 不以
        // scholar.google.com 结尾，不写进来就命不中。
        //
        // 只列门牌，不写 scholar.google.*：没有公共后缀表，那个通配会把
        // scholar.google.evil.com 一起认下来。列不全的那些走通用启发式，不是
        // 坏结果，只是没有下面这两个 selector。
        //
        // .gs_a 是「作者 - 期刊, 年份 - 站点」那一行（作者名 + 刊名 + 域名），
        // .gs_fl 是「[PDF] neurips.cc」和「保存 引用 被引用次数 相关文章」
        // 那两排功能链接。
        match: [
          'scholar.google.com/scholar',
          // 大中华
          'scholar.google.com.hk/scholar', 'scholar.google.com.tw/scholar',
          // 东亚
          'scholar.google.co.jp/scholar', 'scholar.google.co.kr/scholar',
          // 欧洲
          'scholar.google.de/scholar', 'scholar.google.co.uk/scholar',
          'scholar.google.fr/scholar', 'scholar.google.es/scholar',
          'scholar.google.it/scholar', 'scholar.google.nl/scholar',
          'scholar.google.ru/scholar',
          // 美洲
          'scholar.google.ca/scholar', 'scholar.google.com.br/scholar',
          // 亚太
          'scholar.google.com.au/scholar', 'scholar.google.co.in/scholar',
          'scholar.google.com.sg/scholar',
        ],
        state: 'always',
        register: 'academic',
        atomicBlockSelectors: [],
        keepOriginalSelectors: ['.gs_a', '.gs_fl'],
        blockIdAttr: null,
      },
      // ---- R33（D-351）：名单外的站点不再问，常用的社交、问答、新闻站点直接进
      // always。**一个 selector 都不写**：这些站点都没对着真页面查过，写一个猜的
      // atomicBlockSelectors 比不写更糟 —— 猜错了整块不翻，而且没有任何报错。通
      // 用启发式在这些站上是「翻得碎一点」，不是「翻不了」；哪天查实了再补。
      //
      // 主机名是后缀匹配：medium.com 也认 *.medium.com 上的个人博客，
      // substack.com 认 *.substack.com，stackexchange.com 认各个子站。
      {
        // 社交
        match: 'threads.net',
        state: 'always',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'bsky.app',
        state: 'always',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 私信（R33 Q1）：零点击就把私信发给 AI。理由与写法见 x.com 那条。
        match: ['bsky.app/messages', 'bsky.app/messages/*'],
        state: 'never',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'facebook.com',
        state: 'always',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 私信（R33 Q1）：零点击就把私信发给 AI。理由与写法见 x.com 那条。
        match: ['facebook.com/messages', 'facebook.com/messages/*'],
        state: 'never',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'instagram.com',
        state: 'always',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 私信（R33 Q1）：零点击就把私信发给 AI。理由与写法见 x.com 那条。
        match: ['instagram.com/direct', 'instagram.com/direct/*'],
        state: 'never',
        register: 'social',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 长文与通讯
        match: 'medium.com',
        state: 'always',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'substack.com',
        state: 'always',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 问答
        match: 'quora.com',
        state: 'always',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'stackoverflow.com',
        state: 'always',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'stackexchange.com',
        state: 'always',
        register: 'forum',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 新闻
        match: 'nytimes.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'theguardian.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 同一家的两个门牌，写成一条（见 Google 学术那条）。
        match: ['bbc.com', 'bbc.co.uk'],
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'reuters.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'apnews.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'washingtonpost.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'wsj.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'bloomberg.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'cnn.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'ft.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        match: 'economist.com',
        state: 'always',
        register: 'news',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
      {
        // 字幕站（D-351）：正文 —— 标题、简介、评论 —— 不自己翻，也不问；字幕照翻，
        // 而且默认替他把原字幕点开（autoEnableCaptions，见 content/captions/activation.js）。
        // 它不是拒绝：用户写一条 always，正文也跟着翻；写一条 never，字幕一起停。
        // m.youtube.com 以 youtube.com 结尾，这一条已经覆盖它。
        match: 'youtube.com',
        state: 'captions',
        atomicBlockSelectors: [],
        keepOriginalSelectors: [],
        blockIdAttr: null,
      },
    ],
  };
})(globalThis);
