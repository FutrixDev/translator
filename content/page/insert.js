// Blab Translation — 整页翻译：落笔
//
// 把一段译文变成页面上的一个块：按标记重建内联元素和公式，选插入位置，
// 处理表格/flex/网格这些容不下第二行的排版。
// 收集端的编码规则见 content/page/collect.js，两边共用 <a1>…</a1> 这套标记。
(function() {
  'use strict';

  const ctx = window.AI_TRANSLATOR_CONTENT;
  if (!ctx) return;

  const DISPLAYS_WITHOUT_VERTICAL_MARGIN = new Set(['inline', 'contents']);

  function getInlineTranslationTarget(element) {
    if (!element || element.tagName !== 'LI') return element;

    const children = Array.from(element.children).filter((child) => {
      if (ctx.isMathElement(child) || ctx.isIconElement(child)) return false;
      return true;
    });

    if (children.length !== 1) return element;

    const child = children[0];
    const inlineTranslationTags = new Set(['A', 'SPAN', 'LABEL', 'BUTTON']);
    if (!inlineTranslationTags.has(child.tagName)) return element;

    const text = child.textContent ? child.textContent.trim() : '';
    if (text.length < 2) return element;

    return child;
  }

  // 把一段可能含 {{n}} 数学占位符的文本追加进容器。
  // 建立 占位符编号 -> 数学条目 的映射，按“译文中实际出现的顺序”还原。
  // 不能依赖 mathElements 的原始下标顺序：翻译（尤其中英语序差异）经常调换公式
  // 前后位置，例如 “each m KV entries in C^a and C^b” → “C^a 和 C^b 中的每 m 个……”，
  // 会把 {{3}} {{4}} 排到 {{2}} 之前。旧实现按原始顺序逐个 indexOf 并截断剩余文本，
  // 一旦顺序被调换，靠前编号的占位符就会把靠后编号的占位符连同其间文本一起吞掉，
  // 导致后者以字面 {{n}} 残留、且对应公式被丢弃（arxiv 页 C^a/C^b 显示为 {{3}}{{4}}）。
  function appendTextWithMath(container, text, mathByNumber) {
    if (!text) return;

    const placeholderRe = globalThis.TextMarkers.placeholderPattern();
    let lastIndex = 0;
    let match;
    while ((match = placeholderRe.exec(text)) !== null) {
      const math = mathByNumber.get(match[1]);
      // 未知编号（模型幻觉出的占位符）：保留为普通文本，随后随 textBefore 一并插入
      if (!math) continue;

      // 添加占位符前的文本
      const textBefore = text.slice(lastIndex, match.index);
      if (textBefore) {
        container.appendChild(document.createTextNode(textBefore));
      }

      // 还原原始数学元素或 LaTeX 文本（每次出现都独立 clone，兼容重复占位符）
      if (math.type === 'text') {
        container.appendChild(document.createTextNode(math.text));
      } else if (math.element) {
        container.appendChild(math.element.cloneNode(true));
      }

      lastIndex = placeholderRe.lastIndex;
    }

    // 添加最后剩余的文本
    const tail = text.slice(lastIndex);
    if (tail) {
      container.appendChild(document.createTextNode(tail));
    }
  }

  // 原文按换行分行的块（散文 <pre> 和它的段落、white-space: pre-wrap 之类的盒子）：
  // 换行是正文的一部分，译文也照样分行（buildTranslationContent 留着换行，
  // insertTranslationBlock 给译文 pre-wrap：插在块外的译文继承不到块的 white-space，
  // 用 pre-wrap 而不照抄，是因为 pre 不折行，译文会成一条横穿页面的长行）。
  // 其余的块里换行只是排版空白。悬停带公式那条路（buildTranslationContentWithMath）照旧收成空格。
  const LINE_KEEPING_WHITE_SPACE = new Set(['pre', 'pre-wrap', 'pre-line', 'break-spaces']);

  function keepsLineBreaks(element) {
    return !!element && LINE_KEEPING_WHITE_SPACE.has(window.getComputedStyle(element).whiteSpace);
  }

  // 接上前缀（如空格）。原文不分行的块，模型输出里的换行收成空格。
  function prepareTranslation(translatedText, prefix, keepLines = false) {
    return prefix + (keepLines ? translatedText : translatedText.replace(/\s*\n\s*/g, ' '));
  }

  // 用 DOM 操作构建整页翻译一块的译文：还原数学公式占位符 {{n}}，并按内联格式
  // 标记 <a1>…</a1> 克隆原元素重建超链接/内联样式。block 是收集阶段的块，要带
  // text（送出去的原文）：清残骸拿它判哪些标记形状是页面自己的字；markupElements 与
  // mathElements 是收集端给的数组（没有就是 []），缺了是调用方的缺陷，照样抛。
  // 不使用 innerHTML：数学元素直接 cloneNode，标记元素浅 clone 后以 DOM API
  // 组装，译文文本一律走 createTextNode，模型输出里的任何 HTML 都不会被解析。
  function buildTranslationContent(container, translatedText, block, prefix = '') {
    const { markupElements } = block;
    const text = prepareTranslation(translatedText, prefix, keepsLineBreaks(block.element));
    const mathByNumber = globalThis.TextMarkers.mathByNumberOf(block.mathElements);

    const markupByNumber = new Map();
    for (const mk of markupElements) {
      markupByNumber.set(String(mk.index), mk);
    }

    // 栈式重建：开标记 → 浅 clone 原元素（保留 href/class/style，去掉 id 和
    // on* 属性）并下钻；闭标记 → 弹回。对模型输出保持防御：编号或标签名对不上
    // 的标记不重建；错序的闭标记只弹到对应层；缺失的闭标记到结尾自动闭合。最坏
    // 情况（标记全被模型丢掉）退化为纯文本译文。
    //
    // 大小写不敏感 + 容空白和句点，是内置 NMT 逼出来的：实测 en→zh-Hans 会把
    // 开标记大写成 `<A1>`（闭标记仍是 `</a1>`），en→pt 会写出 `</span1 . 3>`。
    // 严格匹配的话，这条链接不但重建不出来，标记还会原样显示给读者。见
    // shared/text-markers.js。
    const markerRe = globalThis.TextMarkers.markerParsePattern();
    // 解析完仍留在正文里的标记残骸（配不上任何一对，下面 continue 掉的那些）不
    // 能直接给读者看，落笔前清掉。一个标记都没发过的块也要清：批量翻译错位时，
    // 别的块的译文会带着标记落进来。原文里本来就写着的同样形状是页面的字，留着，
    // 见 TextMarkers.debrisScrubber。
    const scrubDebris = globalThis.TextMarkers.debrisScrubber(block.text, markupElements);
    const emit = (node, chunk) => {
      appendTextWithMath(node, scrubDebris(chunk), mathByNumber);
    };
    const stack = [{ node: container, index: null }];
    let lastIndex = 0;
    let match;
    while ((match = markerRe.exec(text)) !== null) {
      const { closing, tag, number } = globalThis.TextMarkers.parseMarker(match);
      const entry = markupByNumber.get(number);
      if (!entry || entry.tag !== tag) continue;

      emit(stack[stack.length - 1].node, text.slice(lastIndex, match.index));
      lastIndex = markerRe.lastIndex;

      if (!closing) {
        const el = entry.element.cloneNode(false);
        el.removeAttribute('id');
        for (const attr of Array.from(el.attributes)) {
          if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
        }
        stack[stack.length - 1].node.appendChild(el);
        stack.push({ node: el, index: entry.index });
      } else {
        // findLastIndex：模型把同一编号的开标记重复输出时，闭标记只弹最内层
        const pos = stack.findLastIndex((frame) => frame.index === entry.index);
        if (pos > 0) stack.length = pos;
      }
    }
    emit(stack[stack.length - 1].node, text.slice(lastIndex));
  }

  // 悬停/划词翻译的译文：只还原数学占位符。那条路取原文时不发内联标记
  // （content/hover/blocks.js 不开 preserveMarkup），译文里长得像标记的字只能是
  // 原文自己写的，原样显示，没有可重建也没有可清的。
  function buildTranslationContentWithMath(container, translatedText, mathElements, prefix = '') {
    appendTextWithMath(container, prepareTranslation(translatedText, prefix), globalThis.TextMarkers.mathByNumberOf(mathElements));
  }

  // 译文插进 DOM 不等于看得见：折叠容器（overflow:hidden + max-height）会把它整条
  // 裁掉。见 content-clip-guard.js。
  function keepTranslationVisible(anchor) {
    if (ctx.keepTranslationVisible) ctx.keepTranslationVisible(anchor);
  }

  // 译文放进 DOM 之后要做的四件事，顺序是有讲究的：
  //   1. 把裁剪它的祖先放开（clip guard）——框可能因此长高，第 2 步要量的是放开
  //      之后的样子；
  //   2. 确认页面真给了它地方站（fit guard，见 content-fit-guard.js）。站不住就
  //      撤掉译文，返回 false；
  //   3. 这时候才轮到“仅显示译文”去藏原文。顺序反了会出现最糟的结果——原文被藏
  //      起来，译文又被撤走，那一块彻底空白。
  //   4. 最后才跟上「译文藏着」这个状态。前两步全靠量几何：先加上 hidden 就是
  //      display:none，两个守卫量到的是一个零尺寸的东西 —— 裁剪它的祖先不会被
  //      放开，撑不下的译文也不会被撤掉，等用户把译文放出来，这一批要么被裁着
  //      要么压在别人身上。这四步都在同一个任务里跑完，中间不会有一帧画出来，
  //      所以「先显示再藏起来」看不到。
  //
  // 下面每一处把译文放进 DOM 的分支后面都要跟一次，clip-guard.test.mjs 会数：
  // 插入点比检查点多，就是漏了一处。
  // @param {Element} element 原文块。译文节点自己不认识它 —— 兄弟、块内、slot 内、
  //   flex 内联四种形态里，从译文往回找原文各有各的走法，所以由插入方传进来。
  // @param {object} [before] 插译文之前这一块的样子（ctx.fitBaseline）。fit guard 的
  //   两条横向判据要「页面原本给这一块多少地方、本来切掉多少」，插完就量不到了，
  //   只能在插之前记下来传进去。
  // @param {string} textLang 译文实际是哪门语言（这一轮请求的目标），打进 lang / dir。
  function finishTranslationInsert(element, translationEl, before, lang, textLang) {
    registerTranslation(element, translationEl, false, lang);
    ctx.markLanguage(translationEl, textLang);
    keepTranslationVisible(translationEl);
    // 「仅显示译文」开着时先藏原文再交给 fit guard：框里只剩译文一个人，量出来的
    // 才是它真实的处境。反过来先量就会按「原文 + 译文」的高度白撤一批译文。
    if (ctx.isTranslationOnlyActive()) ctx.hideSourceForTranslation(translationEl);
    if (ctx.keepTranslationInFlow &&
        !ctx.keepTranslationInFlow(translationEl, before)) return false;
    // 守卫量完了，这时候才跟上显隐（第 4 步）。撤掉的那一条走不到这里，也不需要。
    if (ctx.applyTranslationVisibility) ctx.applyTranslationVisibility(translationEl);
    return true;
  }

  // ---- 译文往哪儿插 --------------------------------------------------------
  // 默认插在原文块【后面】当兄弟。三类块不能这么插，共同点是：原文块不只是一段
  // 文字，它还是页面结构、或页面画的那个框的一部分，而兄弟节点分不到那份东西。
  //
  //   - 表格单元格：兄弟 <td> 会给整行多加一列，撑破网格。
  //   - 列表项：兄弟 <li> 是一条幽灵条目——列表长度、li:nth-child、屏读的
  //     「第几项，共几项」全都多算一条。而要压掉它多出来的那个圆点只能上
  //     display:block，那又把译文从条目自己的缩进里拽出去：issue #71 里译文跑到
  //     整个列表的左外侧，既没有圆点也不跟原条目对齐。
  //   - 自己画了框的块（有背景色或背景图，如 alignment.anthropic.com 的
  //     .code-box）：兄弟落在框外面。抄一份页面类名也救不回来——
  //     .ai-translator-inline-block 的 reset 会把 background/border/padding 全抹掉，
  //     结果就是灰框外面挂着一段裸译文，正是 issue #71 的「翻译的内容不在框内」。
  //   - 网格里的一格（父元素是 grid）：兄弟是网格的又一个子项，按自动排布落进
  //     下一个空格，而不是原文那一列。issue #152 的 `.steps li` 是
  //     `grid-template-columns: 28px 1fr`，::before 序号占第一列、<p> 占第二列，
  //     译文就落到第二行第一列——28px 宽，一行两个字竖着往下排。自动排布的子项
  //     计算样式里 grid-column 是 auto，问不到原文实际在哪一格，抄不过去。
  //     「父元素」按排版算（见 layoutParent）：隔着 display:contents
  //     的包裹层、影子根顶层挂在网格宿主上，都是同一回事。
  //   - 用 CSS 画成的表格格子（display:table-cell 的 div）：和 <td> 一样，兄弟会
  //     变成匿名的新一格，表格多出一列。
  //
  // 插到内部这几件事就都自然成立：页面结构没变，缩进、框和格子都是继承来的。
  // 要往里插的块自己是横排 flex（带图标的 <li>、网格里的 flex 卡片）时，「内部」
  // 指的是装着原文的那一项，见 textColumnOf。
  const INSIDE_ONLY_TAGS = new Set(['TD', 'TH', 'LI']);
  // 内容模型只收内联内容的元素：往里插 <div> 是非法嵌套，改用 <span>，块级排版由
  // .ai-translator-inline-block 自带的 display:block 提供。
  const PHRASING_CONTENT_TAGS = new Set(
    ['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'DT', 'LABEL', 'A', 'SPAN', 'BUTTON']);
  // 自己画了框的块，只在普通块级流里才往里插。是 flex/grid 容器的话，框里多半是
  // 好几项并排的内容，没有一列放得下译文，留在框外至少不挤。
  const IN_FLOW_DISPLAYS = new Set(['block', 'flow-root', 'list-item']);

  // 真正给这个元素排版的那个盒子——它的兄弟译文会成为谁的 flex/grid 子项，问的就是它。
  // parentElement 不一定是：display:contents 的祖先不生成盒子，子项直接归它上一层排；
  // 影子根里的顶层节点归宿主排；分进 <slot> 的节点归 slot 那一层排（slot 默认也是
  // contents）。
  function layoutParent(element) {
    let node = element;
    for (;;) {
      let parent = node.assignedSlot || node.parentNode;
      if (parent instanceof ShadowRoot) parent = parent.host;
      if (!(parent instanceof Element)) return null;
      if (window.getComputedStyle(parent).display !== 'contents') return parent;
      node = parent;
    }
  }

  // 这个盒子是不是横着排子项的 flex 容器（flex-direction: row 或 row-reverse）：
  // 多出来的一个子项排在原有子项的旁边，不是下面。
  function isHorizontalFlexContainer(element) {
    const style = window.getComputedStyle(element);
    const flexDirection = style.flexDirection;
    return (style.display === 'flex' || style.display === 'inline-flex') &&
      (flexDirection === 'row' || flexDirection === 'row-reverse' || flexDirection === '');
  }

  // 检测父元素是否是水平布局（flex 或内联水平排列）
  function isHorizontalFlexParent(element) {
    const parent = layoutParent(element);
    if (!parent) return false;
    if (isHorizontalFlexContainer(parent)) return true;
    return !placesBelow(element) && sitsInlineBeside(element);
  }

  // 收集端裹的文字段锚点（text-runs.js：一个元素的直属文字、散文 <pre> 的一段）
  // 是内联 span，读者眼里却是一段正文：译文当块放在它下面，不挂在它右边——
  // 挂在右边就是一整段 0.85em 的淡字接在原文段尾，接着折行。
  function placesBelow(element) {
    return element.classList.contains(ctx.TEXT_RUN_CLASS);
  }

  // 内联排的小元素（链接、标签、按钮、浮动的列表项）：译文挂在它右边。
  function sitsInlineBeside(element) {
    const inlineLayoutTags = new Set(['LI', 'A', 'SPAN', 'LABEL', 'BUTTON']);
    if (!inlineLayoutTags.has(element.tagName)) return false;

    const elementStyle = window.getComputedStyle(element);
    const elementDisplay = elementStyle.display;

    const floatValue = elementStyle.cssFloat || elementStyle.getPropertyValue('float');
    if (floatValue && floatValue !== 'none') {
      return true;
    }

    if (elementDisplay === 'inline' || elementDisplay === 'inline-block' || elementDisplay === 'inline-flex') {
      return true;
    }

    return false;
  }

  function isGridContainer(element) {
    return /(^|-)grid$/.test(window.getComputedStyle(element).display);
  }

  function isGridItem(element) {
    const parent = layoutParent(element);
    return !!parent && isGridContainer(parent);
  }

  // 兄弟节点插在它旁边，会不会被父级的排版当成新的一格：CSS 表格格子旁边多出一个
  // 匿名格子，网格项旁边多出一个被自动排布的网格项。是的话只能往里插。
  function siblingBecomesLayoutItem(element, computedStyle) {
    return computedStyle.display === 'table-cell' || isGridItem(element);
  }

  // 往块【内部】（placement.target）追加译文（或失败标记、悬停的加载占位）。块自己
  // 就是网格时——issue #152 那种只有直接文本的 grid <li>——追加的节点是网格的又一项，
  // 照样会被自动排布塞进窄窄的序号列。原文落在哪一格问不到（见上），就让它横跨
  // 整行：至少不会被挤成一条。
  function appendInside(element, node) {
    element.appendChild(node);
    if (isGridContainer(element)) node.style.setProperty('grid-column', '1 / -1', 'important');
  }

  // 元素自己画了一个看得见的框？只认背景（背景色/背景图）：这是「读者眼里这是一个
  // 框」的强信号。单边框线不算——维基百科那种 border-bottom 的标题只是根分隔线，
  // 把译文塞进标题里反而会让分隔线跑到译文下面。
  function paintsOwnBox(computedStyle) {
    const image = computedStyle.backgroundImage;
    if (image && image !== 'none') return true;
    const color = computedStyle.backgroundColor;
    if (!color || color === 'transparent') return false;
    const parsed = color.match(/rgba?\(([^)]+)\)/);
    if (!parsed) return true; // 认不出的颜色语法（color(display-p3 …) 等）：作者设过就算
    const parts = parsed[1].split(',').map((part) => parseFloat(part));
    const alpha = parts.length > 3 ? parts[3] : 1;
    return alpha > 0.02;
  }

  // 要往里插的块自己是横排 flex 容器——`<li style="display:flex"><svg/>文字</li>`、
  // 网格里一张 display:flex 的卡片——追加进去的译文就是它的又一个子项，排在原文
  // 【旁边】：图标一列、原文一列、译文挤在剩下那一截里。flex 行不折行，译文要落在
  // 原文下面，只能进装着原文的那一项。这里找出那一项：唯一一个有字的子项，图标和
  // 公式不算。字是容器的直属文本时，那一项是匿名的，没有节点可挂，先裹进锚点 span
  // ——它本来就单独成一项，裹起来排版不变。有字的子项不止一个（字和 <strong> 交错着
  // 各自成项）就没有「那一列」，返回容器本身。
  // 裹会搬动页面自己的文本节点（visibility.js 的 wrap 记过同一个风险：框架重渲染时
  // 可能找不到原父节点）。收集端的 wrapDirectTextRuns 默认就这么裹，这里同样接受；
  // 撤译文时 span 留着不拆，下一轮收集认它是这一块的直属文本（collect.js 的 getDirectText）。
  // 和 getInlineTranslationTarget 不是一题：那边块自己是横排里的一项（导航菜单的
  // <li>），译文跟在原文右边，只认唯一一个链接/span 子元素；这里块自己是横排，直属
  // 文本也是一项，要找的是能在下面再放一行的那一列。
  function textColumnOf(element) {
    if (element.shadowRoot || !isHorizontalFlexContainer(element)) return element;
    // 切法是 ctx.splitRuns（text-runs.js）：文字与注释并成一段（React 在相邻文本
    // 节点之间插注释，它们仍是同一个匿名项），图标、公式、我们插进去的译文断开、
    // 不算一项，别的元素各自是一项。
    const items = ctx.splitRuns([...element.childNodes], (node) => {
      if (node.nodeType !== Node.ELEMENT_NODE) return 'run';
      return ctx.isIconElement(node) || ctx.isMathElement(node)
        || node.classList.contains('ai-translator-inline-block') ? 'break' : 'anchor';
    });
    const textOf = (item) => (Array.isArray(item)
      ? item.filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.data).join('')
      : item.textContent);
    const withText = items.filter((item) => textOf(item).trim());
    if (withText.length !== 1) return element;
    const column = withText[0];
    return Array.isArray(column) ? ctx.wrapLayoutColumn(column) : textColumnOf(column);
  }

  const POSITION_CLASSES = /\b(absolute|fixed|sticky|relative|inset-\S*|top-\S*|bottom-\S*|left-\S*|right-\S*|z-\S*)\b/g;

  // 插在原文块后面的译文照抄原文块的类名，保住页面给这类块的样式（如 ltx_p 用于
  // MathML 内联显示）。整页翻译和悬停/划选都用这一份，抄的时候拿掉三样：
  //   · 「翻过了」的标记；
  //   · 锚点的类名：带着它的译文会被收集端当成又一段原文，还会被锚点那条规则压成内联；
  //   · 位置类（absolute/fixed/inset-*…）：照抄会把译文甩到页面另一头。
  function translationClassName(element) {
    return element.className
      .replace('ai-translator-translated', '')
      .replace(ctx.TEXT_RUN_CLASS, '')
      .replace(POSITION_CLASSES, '')
      .trim();
  }

  // @returns {{inside: boolean, target: Element, tag: string}} inside=true 时往 target 里
  //   追加、tag 是要新建的标签名；target 一般就是 element，横排 flex 时是装原文的那一项。
  //   找那一项可能就地裹一次直属文本（textColumnOf），所以只在马上要落笔时问。
  function getTranslationPlacement(element, computedStyle) {
    const style = computedStyle || window.getComputedStyle(element);
    const inside = INSIDE_ONLY_TAGS.has(element.tagName) || siblingBecomesLayoutItem(element, style)
      || (paintsOwnBox(style) && IN_FLOW_DISPLAYS.has(style.display));
    const target = inside ? textColumnOf(element) : element;
    return {
      inside,
      target,
      tag: PHRASING_CONTENT_TAGS.has(target.tagName) ? 'span' : 'div'
    };
  }

  // ---- 译文的身份与撤除 ----------------------------------------------------
  // 「这个元素翻过了」以前只靠 `.ai-translator-translated` 记，那是**节点身份**；
  // 虚拟列表回收节点之后它就在说谎。真正的判据是内容指纹，见 shared/block-identity.js。
  // 那个模块只回答「是不是同一段内容」，摘节点的事留在这里：插入有五种形态，
  // 只有这个文件知道自己插的是哪一种。

  // lang：这段译文**是译成哪门语言的**，由发起这一轮的人一路带进来。
  //
  // 不在这里现问设置。译文是一次请求的结果，而那次请求是更早的时候按**当时的**
  // 目标语言发出去的，这中间用户完全可能改过。现问就会把旧语言的译文盖上新语言
  // 的戳，下一轮收集端一看「语言没变」直接跳过 —— 那一块永远停在旧语言上，页面
  // 上还看不出任何异样。一轮翻译只认一门语言，那一门在 page/batch.js 的
  // runTranslationPass 开跑时就定死了。
  //
  // 没人说就登记成 null：BlockIdentity 把 null 读作「没说」，陈旧判定于是不问语言
  // 这一维 —— 正是「不知道」该有的样子（见 shared/block-identity.js 的 register）。
  // 这一批译文可能是在用户点了「显示原文」之后才落到 DOM 里的：整页翻译跑一轮要
  // 几十秒，中途的开关只管得到当时已经插好的块 —— 新插进来的这一条得自己跟上当
  // 前状态，否则藏了一次译文还会一批批冒出来。跟上这件事在 finishTranslationInsert
  // 的最后一步做，不在这里：这里跑在两个几何守卫之前（见那边的第 4 条）。
  //
  function registerTranslation(element, translationEl, managed, lang) {
    // 指纹在这里算而不是让收集端算好带过来：算法只有一个入口，收集端和落笔端
    // 就不可能各归一化一套。译文节点这时已经在 DOM 里了，readSourceText 认得出
    // 它是我们自己的，不会把它算进原文。
    const fingerprint = globalThis.BlockIdentity.fingerprint(ctx.readSourceText(element));
    globalThis.BlockIdentity.register(element, {
      fingerprint,
      translationEl: translationEl || null,
      managed: !!managed,
      lang
    });
  }

  // 页内记忆（BlockIdentity.remember）唯一的写入点：落了笔的译文由
  // insertTranslationBlock 在插好之后记一次。
  // 单页应用把同样文字的节点整片重建时，装回那一层（content/page/recall.js）拿它
  // 把译文放回新节点，不再发请求。
  //
  // 条目由落笔的调用方给齐（page/batch.js 的 landTranslation），这里原样记下：
  //   · source —— 送出去的那份原文 block.text（收集端 getTextWithMathPlaceholders
  //     产出、请求体里发的就是它），也是记忆的键：装回时新块的 block.text 逐字等于
  //     它才查得到，标记编号对不上的译文不会被装到别的结构上；
  //   · translation —— 落笔的原样译文（含内联标记），装回时按新节点自己的标记重建；
  //   · targetLangChecked —— 这条译文过没过「跳过目标语言」那道检测。之后用户把
  //     检测打开，没过的那些不能再装回，回到批量那条路由检测本身来判。
  // @param {string|null} lang 记进身份的那一门（见 registerTranslation）
  // @param {{source: string, translation: string, targetLangChecked: boolean}} landed
  function rememberLanded(lang, landed) {
    globalThis.BlockIdentity.remember(lang, landed);
  }

  // 节点被回收去装别的内容了：把上一条译文整条摘掉，让这一块重新变回「没翻过」。
  // 摘的东西比一个 remove() 多：
  //   · 为它让出位置而藏起来的原文要放回去，否则新内容连原文都不显示（撤译文
  //     那条路——content-fit-guard.js 的 yieldOrDrop——也是这么成对做的）；
  //   · `.ai-translator-translated` 必须摘，它是发现层 closest() 串里的一员，
  //     留着的话放开的块下一轮照样被跳过，等于没放开。
  // @returns {boolean} 这个元素上本来有没有译文
  function releaseTranslation(element) {
    const entry = globalThis.BlockIdentity.lookup(element);
    if (!entry) return false;
    globalThis.BlockIdentity.forget(element);
    if (entry.translationEl) {
      if (entry.managed) {
        // 两条都按仓库里既有的写法留守卫（content-fit-guard.js:265、
        // content-hover-translation.js:89）：这两个模块在 manifest 里排在前面，
        // 真实页面上一定在，而只装整页翻译那几个模块的 DOM 夹具里不一定。
        if (ctx.releaseManagedTranslation) ctx.releaseManagedTranslation(entry.translationEl);
      } else {
        if (ctx.releaseSourceForTranslation) ctx.releaseSourceForTranslation(entry.translationEl);
        entry.translationEl.remove();
      }
    }
    element.classList.remove('ai-translator-translated');
    return true;
  }

  // 页面上已经挂着一条译文，我们手里又来了一条：让不让位。
  //
  // 问的是三方而不是两方。只比「页面上那条的语言」和「我们这条的语言」的话，两轮
  // 同时在飞时就成了谁最后落地谁说了算，而两个方向都会出事：
  //
  //   · 只看 class 一律拒收（这里原来的写法）：用户在一轮手动整页翻译跑着的时候
  //     改了目标语言，调度层按 RESTART_KEYS 另起一轮，旧那轮的中文先落地；新那轮
  //     的日文回来时被拒，这一轮静默地什么都没写，而调用方照样把它记成「有结果
  //     了」。页面上那条中文从此没有任何东西会再动它 —— 收集端下一轮也不会，
  //     class 还在。
  //   · 反过来「语言不一样就换掉」：同一场竞速里新那轮的日文先落地，旧那轮的中文
  //     随后回来，一样「语言不一样」，于是把日文又换回中文；新那轮的台账早把这
  //     一块记成有结果了，同样再没人动它。
  //
  // 所以裁决者只能是**此刻这一页该译成的那门语言**：我们这条正是它，才有资格换掉
  // 页面上那条；不是它，就按「晚到的旧货」处理，不动页面。
  //
  // 这一处现问设置，和「一轮之内目标语言取一次」（page/batch.js 的 passTarget）
  // 不矛盾：那一条管的是**记什么戳** —— 戳必须是发请求时的那一门，否则戳和译文
  // 对不上；这一条管的是**谁说了算** —— 只能是用户此刻要的那一门。
  //
  // null 一律当「不知道」，不知道就不动页面。两处会出现：没登记过身份
  // （lookup 落空），以及登记时没说语言（entry.lang，见 registerTranslation）。
  // 调用方自己没说语言（lang == null）不必单列一条：那时 lang 既不可能等于
  // entry.lang 之外的某个具体值，也不可能等于 current，最后一行自然答 false。
  function supersedesExistingTranslation(element, lang) {
    const entry = globalThis.BlockIdentity.lookup(element);
    if (!entry || entry.lang == null || entry.lang === lang) return false;
    return lang === ctx.currentTargetLang();
  }

  // 失败标记（content/page/failed-blocks.js 造好的那个 span）放在译文本来会落的
  // 位置：插入点和 insertTranslationBlock 的分支一一对应，只是不复制样式、不登记
  // 身份 —— 标记不是译文，这一块仍然算「没翻过」。
  // 受管容器（只读编辑器）不放：编辑器会删掉插进子树的节点，而 ::after 那条路
  // 只能画纯文本，放不下一个能点的按钮。这一块就和从前一样静默留空。
  // @returns {boolean} 放上了没有
  function placeFailureMarker(block, marker) {
    const element = block.element;
    if (!element || !element.parentNode) return false;
    if (ctx.isInsideManagedDomRoot(element)) return false;
    if (isHorizontalFlexParent(element)) {
      marker.classList.add('ai-translator-inline-right');
      getInlineTranslationTarget(element).appendChild(marker);
    } else if (element.hasAttribute('slot')) {
      element.appendChild(marker);
    } else {
      const placement = getTranslationPlacement(element);
      if (placement.inside) {
        appendInside(placement.target, marker);
      } else {
        element.after(marker);
      }
    }
    // 用户点了「显示原文」之后才失败的块：标记跟上当前状态，和译文一起藏。
    ctx.applyTranslationVisibility(marker);
    return true;
  }

  // 插入翻译块
  // lang：见 registerTranslation —— 这一轮译成的是哪门语言，由调用方带进来；
  // 不带就是「没说」，这一块的身份里不记语言。
  // textLang：译文文字本身的语言（请求的目标，从不为空），决定 lang / dir 和对齐。
  // 它和 lang 不是一回事：lang 的空串是「跟随浏览器」这个身份，不是一门语言。
  // 必传 —— 漏传是调用方的程序错误，猜一门语言写进 dir 只会把排版悄悄弄反。
  // landed：要记进页内记忆的那一条（见 rememberLanded）。不带就是不记 —— 生产上
  // 只有 page/batch.js 的 landTranslation 调这里，记不记由它按译法代次定。
  function insertTranslationBlock(block, translation, { lang = null, textLang, landed = null } = {}) {
    if (!textLang) throw new Error('insertTranslationBlock: textLang is required');
    if (!placeTranslation(block, translation, lang, textLang)) return;
    // 记的是真登记上的那条：插入端拒收（同语言已有译文、原文壳子、节点已摘下）
    // 的不记。fit guard 事后把译文撤掉的照记 —— 登记已经发生，重建出来的节点
    // 装回时同样走 fit guard，再撤一次也不发请求。
    if (landed !== null) rememberLanded(lang, landed);
  }

  // 把译文插到页面上并登记身份。@returns {boolean} 登记上了没有（拒收为 false）
  function placeTranslation(block, translation, lang, textLang) {
    const element = block.element;
    if (!element || !element.parentNode) return false;

    // 这个元素上已经挂着一条译文了。动不动它，见 supersedesExistingTranslation。
    if (element.classList.contains('ai-translator-translated')) {
      if (!supersedesExistingTranslation(element, lang)) return false;
      releaseTranslation(element);
    }
    if (element.classList.contains('ai-translator-inline-source')) return false;

    // 受管容器（只读的 Lexical / ProseMirror 等）会删掉插进子树的译文节点，这里
    // 把译文画成原文块自己的 ::after —— 生成内容不是节点，编辑器看不见它，而且它
    // 占真实排版空间，后面的段落被顶下去而不是被盖住。见 content-managed-translation.js。
    // 受管容器里只有这一条路：画不了就拒收，不退回下面插真节点的路（那条路插进去的
    // 节点编辑器下一帧就撤掉）。收集端问的是同一个判定，走到拒收只可能是收集之后
    // 这一块变了（站点给它加了 ::after、它被改成了 flex），或者规则写不进样式表。
    if (ctx.isInsideManagedDomRoot(element)) {
      const { mathElements } = block;
      if (!ctx.canRenderManagedTranslation(element, { mathElements })) {
        console.warn('Blab Translation: managed block refused at insert — generated content cannot carry it');
        return false;
      }
      // ::after 的 content 只能是纯文本，内联格式标记在这里还原不了，剥掉了事。
      // 用 debrisScrubber 而不是笼统的 markerPattern：原文里本来就写着的同样
      // 形状留着，正文本来就含 <b2> 这类字样的页面（HTML 教程等）不会被误删。
      // 先剥标记，占位符由 renderManagedTranslation 还原成文字。
      const handle = ctx.renderManagedTranslation(
        element,
        globalThis.TextMarkers.debrisScrubber(block.text, block.markupElements)(translation),
        { textLang, mathElements }
      );
      if (!handle) {
        console.warn('Blab Translation: managed block refused at insert — the stylesheet rule could not be written');
        return false;
      }
      element.classList.add('ai-translator-translated');
      // 这条没有可插的节点，所以也走不到 finishTranslationInsert，身份得自己登记。
      registerTranslation(element, handle, true, lang);
      // ::after 把原文块撑高，撑出去的那部分同样可能被折叠祖先裁掉，量原文块
      keepTranslationVisible(element);
      return true;
    }

    // 标记为已翻译
    element.classList.add('ai-translator-translated');

    // 页面原本给这一块多少横向空间、本来切掉多少。插完就问不到了（收缩包裹的框会被
    // 译文自己撑宽，nowrap 的框会把多出来的切掉），fit guard 的横向判据要的就是这个，
    // 所以在动 DOM 之前量。fit guard 跟 keepTranslationInFlow 同一个文件，没装就两样都没有。
    const before = ctx.fitBaseline ? ctx.fitBaseline(element) : undefined;

    // 检测是否在水平布局中
    const isHorizontalFlex = isHorizontalFlexParent(element);
    const inlineTarget = isHorizontalFlex ? getInlineTranslationTarget(element) : element;

    // 复制所有关键样式，包括颜色
    const computedStyle = window.getComputedStyle(inlineTarget);
    const baseStyle = `
      font-size: ${computedStyle.fontSize};
      font-family: ${computedStyle.fontFamily};
      font-weight: ${computedStyle.fontWeight};
      line-height: ${computedStyle.lineHeight};
      text-align: ${ctx.translationTextAlign(computedStyle, TargetLang.direction(textLang))};
      color: ${computedStyle.color};
      letter-spacing: ${computedStyle.letterSpacing};
      opacity: 0.85;
    ` + (keepsLineBreaks(element) ? 'white-space: pre-wrap;' : '');

    if (isHorizontalFlex) {
      // 对于水平 flex 布局（如顶部导航），将翻译插入到元素内部
      // 翻译显示在原文右侧（inline），保持菜单栏高度不变
      const translationEl = document.createElement('span');
      translationEl.className = 'ai-translator-inline-block ai-translator-inline-right';

      buildTranslationContent(translationEl, translation, block, ' ');

      translationEl.style.cssText = `
        font-size: 0.85em;
        font-family: ${computedStyle.fontFamily};
        font-weight: ${computedStyle.fontWeight};
        line-height: ${computedStyle.lineHeight};
        color: ${computedStyle.color};
        letter-spacing: ${computedStyle.letterSpacing};
        opacity: 0.7;
        display: inline;
        margin: 0;
        padding: 0;
      `;
      // 和原文隔开 4px，开在原文方向的起始边：LTR 流里译文在原文右边，间隙在它左边；
      // RTL 流里译文在原文左边，间隙在它右边。
      translationEl.style.setProperty(`margin-${ctx.startSide(computedStyle)}`, '4px', 'important');

      // 将翻译作为子元素追加到原元素内部（跟在原文后面）
      inlineTarget.appendChild(translationEl);
      finishTranslationInsert(element, translationEl, before, lang, textLang);
    } else if (element.hasAttribute('slot')) {
      // 有 slot 属性的元素（Web Components 的内容分发）：在它旁边插兄弟会破坏 Shadow DOM
      // 的结构，译文追加到它内部。要先于 getTranslationPlacement 问：那边找装原文的
      // 那一项时可能就地裹一次直属文本，这一支用不上。
      // 使用 span 而不是复制标签名，避免嵌套问题（如 a > a）
      const internalTranslation = document.createElement('span');
      internalTranslation.className = 'ai-translator-inline-block';
      buildTranslationContent(internalTranslation, translation, block);
      internalTranslation.style.cssText = baseStyle + `
        display: block;
        margin: 0;
        padding: 0;
        box-sizing: border-box;
      `;
      element.appendChild(internalTranslation);
      finishTranslationInsert(element, internalTranslation, before, lang, textLang);
    } else {
      // 对于非水平 flex 布局（如侧边栏），默认插入为同级元素；
      // 哪些块只能往内部插、插什么标签，见 getTranslationPlacement
      const placement = getTranslationPlacement(element, computedStyle);
      const translationEl = document.createElement(placement.inside ? placement.tag : element.tagName);

      // 复制原始元素的类名（见 translationClassName），然后添加我们的标记类。
      // 往内部插时不复制：单元格专属样式（列宽/对齐）会带歪译文块，而页面画的那个框
      // 会在框里再画一个一模一样的框——内部译文要的样式本来就是继承来的
      if (element.className && !placement.inside) {
        translationEl.className = translationClassName(element);
      }
      translationEl.classList.add('ai-translator-inline-block');

      buildTranslationContent(translationEl, translation, block);
      if (ctx.hasRealMath(block.mathElements)) {
        // 有数学公式时，尽量少设置内联样式，让页面 CSS 控制布局
        // 只设置 opacity 来区分译文。只有 translate="no" /「保留原文」的原样元素
        // 不算公式（collect.js 的 hasRealMath），走下面的完整样式
        translationEl.style.opacity = '0.85';
      } else {
        // 无数学公式时，设置完整样式（含只带内联标记的富文本块——克隆出来的
        // 链接/强调元素自带类名，页面 CSS 会在 baseStyle 之上继续生效）。
        // 注意：不要在这里设置水平 margin。有些页面通过在原元素上设置
        // `margin-left/right: auto` 让每个块居中（例如 Anthropic 文章的
        // `.prose > *`），一旦强制 `margin: 0` 就会把译文钉在容器左侧，而原文
        // 仍然居中，导致译文错位到左边。上下间距由 `.ai-translator-inline-block`
        // 类（带 !important）控制。
        translationEl.style.cssText = baseStyle + `
          padding: 0;
          box-sizing: border-box;
        `;
      }

      // 兄弟译文和原文之间的距离，从来不是 `.ai-translator-inline-block` 那条
      // 0.15em 说了算：相邻外边距会合并，合并值是 max(正) + min(负)，原文的
      // margin-bottom 站在同一道缝里，两边谁大谁赢。
      //   · 原文 margin-bottom 为负时（alignment.anthropic.com 的
      //     `.code-box p { margin: -12px 0 }` 拿来抵消 <br>），页面把两个块吸到
      //     一起，译文直接叠在原文上；
      //   · 原文 margin-bottom 为正时（claude.com 正文是 31.43px，段间 16px），
      //     页面把译文推开到离原文 31px、离下一段 16px 的地方——译文离下一段
      //     比离自己的原文还近，读起来像是下一段的译文。
      // 两种都是同一道算术题：想要间距 g，就令译文 margin-top = -原文 mb + g。
      // 合并时得 mb + (-mb + g) = g；flex/grid 里兄弟外边距不合并，直接相加也是
      // g。所以不必判断在不在合并语境里，一个式子两头都成立。
      // 再把原文的下外边距让给译文（负外边距除外，那是页面用来吸下一个块的，
      // 照抄会把下一段拽到译文身上），「原文 + 译文」这一对就正好占住原文原来
      // 的位置，页面自己的段落节奏不受影响。
      if (!placement.inside) {
        const sourceMarginBottom = DISPLAYS_WITHOUT_VERTICAL_MARGIN.has(computedStyle.display)
          ? 0
          : parseFloat(computedStyle.marginBottom) || 0;
        const gap = (parseFloat(computedStyle.fontSize) || 16) * 0.15;
        // 补偿量交给 CSS 而不是直接写死 margin-top：原文被藏起来时（仅显示译文 /
        // fit guard 让位）这份补偿必须失效，那件事只有 CSS 看得见。
        translationEl.style.setProperty(
          '--ai-translator-pair-margin-top', `${Math.round(-sourceMarginBottom + gap)}px`);
        translationEl.style.setProperty(
          'margin-bottom', `${Math.round(Math.max(sourceMarginBottom, gap))}px`, 'important');
      }

      // 原文文字前面有 icon 等前置元素时，译文让出同样的缩进（写在原文的起始边）
      ctx.applyTextInset(translationEl, placement.target, { fromContentBox: placement.inside });

      if (placement.inside) {
        // 译文作为块级子节点追加到原文块【内部】，显示在原内容下方。
        // 用 <div>/<span>（而非复制标签名）避免 td 内嵌 td、li 内嵌 li 这类非法结构。
        appendInside(placement.target, translationEl);
        finishTranslationInsert(element, translationEl, before, lang, textLang);
      } else {
        // 插入到原元素后面
        element.after(translationEl);
        finishTranslationInsert(element, translationEl, before, lang, textLang);
      }
    }
    return true;
  }

  ctx.buildTranslationContent = buildTranslationContent;
  ctx.buildTranslationContentWithMath = buildTranslationContentWithMath;
  ctx.getInlineTranslationTarget = getInlineTranslationTarget;
  ctx.isHorizontalFlexParent = isHorizontalFlexParent;
  ctx.getTranslationPlacement = getTranslationPlacement;
  ctx.translationClassName = translationClassName;
  ctx.appendInside = appendInside;
  ctx.insertTranslationBlock = insertTranslationBlock;
  ctx.placeFailureMarker = placeFailureMarker;
  ctx.releaseTranslation = releaseTranslation;
})();
