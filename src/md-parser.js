/**
 * 雷泉 LOFTER 图文发文助手 - Markdown 解析与 LOFTER HTML 渲染模块
 * - 支持 Chrome 扩展内容脚本（globalThis.LofterMdParser）与 Node.js 18+ 单测复用
 * - 精准解析一级/多级标题、段落、引用块、分割线、图片（支持括号/空格/title 路径与紧邻斜体图注）
 * - 生成符合 LOFTER TipTap / ProseMirror (LofterImage) 与 UEditor 的安全 HTML
 */
(function (root) {
  'use strict';

  const MIDDLE_PARAMS = '?imageView&thumbnail=1080x0&quality=90&interlace=1&type=jpg';
  const SMALL_PARAMS = '?imageView&thumbnail=500x0&quality=90&interlace=1&type=jpg';
  const LEOSENA_TITLE_PREFIX = '【レオ泉】';

  /**
   * 按 Unicode 码点安全截断字符串，避免把 emoji 代理对劈成乱码
   * @param {string} str
   * @param {number} maxLen
   * @returns {string}
   */
  function truncateCodePoints(str, maxLen) {
    const chars = Array.from(String(str || ''));
    return chars.length > maxLen ? chars.slice(0, maxLen).join('') : chars.join('');
  }

  /**
   * HTML 特殊字符转义，杜绝 HTML 注入
   * @param {string} str
   * @returns {string}
   */
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * 校验图片 URL 是否为安全的 HTTP/HTTPS 链接
   * @param {string} url
   * @returns {boolean}
   */
  function isSafeHttpUrl(url) {
    return /^https?:\/\/[^\s"'<>]+$/i.test(String(url || '').trim());
  }

  /**
   * 为标题补全雷泉标准前缀【レオ泉】（若已存在则不重复添加）
   * @param {string} title
   * @returns {string}
   */
  function ensureLeosenaTitlePrefix(title) {
    const clean = String(title || '').trim();
    if (!clean) return LEOSENA_TITLE_PREFIX;
    if (clean.startsWith(LEOSENA_TITLE_PREFIX)) return clean;
    return `${LEOSENA_TITLE_PREFIX}${clean}`;
  }

  /**
   * 解析独立图片行 `![alt](dest "optional title")`，支持路径中含空格、括号 `(1)` 与尖括号 `<...>`
   * @param {string} line
   * @returns {{ alt: string, dest: string } | null}
   */
  function parseImageLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed.startsWith('![')) return null;
    const altEnd = trimmed.indexOf('](');
    if (altEnd === -1 || !trimmed.endsWith(')')) return null;

    const alt = trimmed.slice(2, altEnd).trim();
    let inner = trimmed.slice(altEnd + 2, -1).trim();
    if (!inner) return null;

    let dest = '';
    if (inner.startsWith('<')) {
      const closeAngle = inner.indexOf('>');
      if (closeAngle === -1) return null;
      dest = inner.slice(1, closeAngle).trim();
    } else {
      // 剥离尾部可选的 "title" 或 'title'
      const titleMatch = inner.match(/^(.+?)\s+(?:"[^"]*"|'[^']*')\s*$/);
      dest = (titleMatch ? titleMatch[1] : inner).trim();
    }

    if (!dest) return null;
    return { alt, dest };
  }

  /**
   * 规范化图片相对路径并提取文件名（兼容正反斜杠、./ 前缀、URL 编码）
   * @param {string} rawPath
   * @returns {{ raw: string, normalized: string, basename: string }}
   */
  function normalizeImagePath(rawPath) {
    const trimmed = String(rawPath || '').trim().replace(/^<|>$/g, '');
    let decoded = trimmed;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch (_) {
      // 非合法百分号编码时保留原样
    }
    const normalized = decoded.replace(/\\/g, '/').replace(/^\.\//, '');
    const parts = normalized.split('/');
    const basename = parts[parts.length - 1] || normalized;
    return { raw: trimmed, normalized, basename };
  }

  /**
   * 渲染段内行内 Markdown 语法（支持粗斜体、加粗嵌套斜体、斜体、删除线）
   * @param {string} text
   * @returns {string}
   */
  function renderInline(text) {
    let s = escapeHtml(text);
    // 1. 粗斜体 ***text***
    s = s.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    // 2. 加粗 **text**（允许内部嵌套单星号 *斜体*）
    s = s.replace(/\*\*((?:(?!\*\*).)+?)\*\*/g, (_, inner) => {
      const nested = inner.replace(/(^|[^*])\*([^*\s][^*\n]*?[^*\s]|[^*\s])\*(?!\*)/g, '$1<em>$2</em>');
      return `<strong>${nested}</strong>`;
    });
    // 3. 普通斜体 *text*
    s = s.replace(/(^|[^*])\*([^*\s][^*\n]*?[^*\s]|[^*\s])\*(?!\*)/g, '$1<em>$2</em>');
    // 4. 删除线 ~~text~~
    s = s.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>');
    return s;
  }

  /**
   * 判断正文首段是否已自带雷泉排雷/声明前言
   * @param {Array<{ type: string, text?: string }>} blocks
   * @returns {boolean}
   */
  function hasLeadingDisclaimer(blocks) {
    const firstPara = (blocks || []).find((b) => b.type === 'paragraph');
    if (!firstPara || !firstPara.text) return false;
    return /(?:CP向|非乙女|OOC致歉|致歉一切|预警|排雷|避雷|慎入)/i.test(firstPara.text);
  }

  /**
   * 解析 Markdown 全文为结构化数据
   * @param {string} markdown
   */
  function parseMarkdown(markdown) {
    const text = String(markdown || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');

    let title = '';
    const blocks = [];
    const images = [];
    let leadCandidate = '';

    const captionItalicRe = /^\*([^*\n]+)\*\s*$/;

    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      // 第一处一级标题提取为文章标题；后续一级及二~六级标题统一转为小标题块
      const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const hText = headingMatch[2].trim();
        if (level === 1 && !title) {
          title = hText;
        } else {
          blocks.push({
            type: 'heading',
            level,
            text: hText,
          });
        }
        i += 1;
        continue;
      }

      if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
        blocks.push({ type: 'hr' });
        i += 1;
        continue;
      }

      const imgParsed = parseImageLine(trimmed);
      if (imgParsed) {
        const alt = imgParsed.alt;
        const pathInfo = normalizeImagePath(imgParsed.dest);
        let caption = '';

        // 紧跟图片下一行（无空行）的斜体行识别为图注
        if (i + 1 < lines.length) {
          const capMatch = lines[i + 1].trim().match(captionItalicRe);
          if (capMatch) {
            caption = capMatch[1].trim();
            i += 1;
          }
        }

        const imgRecord = {
          index: images.length,
          alt,
          caption,
          rawPath: pathInfo.raw,
          normalizedPath: pathInfo.normalized,
          basename: pathInfo.basename,
        };
        images.push(imgRecord);
        blocks.push({
          type: 'image',
          imageIndex: imgRecord.index,
          alt,
          caption,
          rawPath: pathInfo.raw,
          normalizedPath: pathInfo.normalized,
          basename: pathInfo.basename,
        });
        i += 1;
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        const quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i += 1;
        }
        blocks.push({
          type: 'blockquote',
          text: quoteLines.join('\n').trim(),
        });
        continue;
      }

      blocks.push({
        type: 'paragraph',
        text: trimmed,
      });

      if (
        !leadCandidate &&
        blocks.length <= 3 &&
        trimmed.length >= 15 &&
        trimmed.length <= 100 &&
        !/(?:^CP向|致歉|OOC|排雷|避雷|预警)/i.test(trimmed)
      ) {
        leadCandidate = trimmed;
      }

      i += 1;
    }

    const plainText = blocks
      .map((b) => (b.type === 'paragraph' || b.type === 'heading' || b.type === 'blockquote' ? b.text : ''))
      .join('\n');
    const hanMatches = plainText.match(/[\u4E00-\u9FFF]/g);

    return {
      title,
      leadCandidate,
      hasDisclaimer: hasLeadingDisclaimer(blocks),
      blocks,
      images,
      stats: {
        hanCount: hanMatches ? hanMatches.length : 0,
        totalChars: plainText.replace(/\s+/g, '').length,
        paragraphCount: blocks.filter((b) => b.type === 'paragraph').length,
        imageCount: images.length,
      },
    };
  }

  /**
   * 构造符合 LOFTER schema 的安全图片标签
   */
  function buildImageTag(uploaded, alt, mode) {
    const baseUrl = String((uploaded && uploaded.url) || '').split('?')[0].trim();
    if (!isSafeHttpUrl(baseUrl)) {
      return '';
    }
    const safeAlt = escapeHtml(alt || '');
    if (mode === 'long') {
      return `<p><img src="${escapeHtml(baseUrl)}" alt="${safeAlt}" title="${safeAlt}" /></p>`;
    }
    const midSrc = `${baseUrl}${MIDDLE_PARAMS}`;
    const smallSrc = `${baseUrl}${SMALL_PARAMS}`;
    return `<p><img src="${escapeHtml(midSrc)}" smallsrc="${escapeHtml(smallSrc)}" alt="${safeAlt}" title="${safeAlt}"></p>`;
  }

  /**
   * 渲染结构化文档为 LOFTER 编辑器 HTML
   */
  function renderLofterHtml(parsed, options) {
    const opts = Object.assign(
      {
        mode: 'text',
        includeImages: true,
        includeCaptions: true,
        boldHeadings: true,
        blankLineBetweenParas: false,
        prependDisclaimer: false,
        disclaimerText: '',
        uploadedMap: {},
      },
      options || {}
    );

    const htmlParts = [];
    const uploadedMap = opts.uploadedMap || {};

    if (opts.prependDisclaimer && opts.disclaimerText && !hasLeadingDisclaimer(parsed.blocks)) {
      htmlParts.push(`<p>${renderInline(opts.disclaimerText.trim())}</p>`);
      htmlParts.push('<p><br></p>');
    }

    for (let idx = 0; idx < parsed.blocks.length; idx += 1) {
      const block = parsed.blocks[idx];

      if (block.type === 'heading') {
        if (htmlParts.length > 0) {
          htmlParts.push('<p><br></p>');
        }
        const safeHeading = renderInline(block.text);
        htmlParts.push(opts.boldHeadings ? `<p><strong>${safeHeading}</strong></p>` : `<p>${safeHeading}</p>`);
        continue;
      }

      if (block.type === 'hr') {
        htmlParts.push('<p>──────────</p>');
        continue;
      }

      if (block.type === 'blockquote') {
        const qLines = block.text
          .split('\n')
          .map((l) => `<p>${renderInline(l)}</p>`)
          .join('');
        htmlParts.push(`<blockquote>${qLines}</blockquote>`);
        continue;
      }

      if (block.type === 'image') {
        if (!opts.includeImages) {
          continue;
        }
        const uploaded = Object.prototype.hasOwnProperty.call(uploadedMap, block.imageIndex)
          ? uploadedMap[block.imageIndex]
          : null;
        const tag = uploaded ? buildImageTag(uploaded, block.alt, opts.mode) : '';
        if (tag) {
          htmlParts.push(tag);
          if (opts.includeCaptions && block.caption) {
            htmlParts.push(`<p><em>${escapeHtml(block.caption)}</em></p>`);
          }
        }
        continue;
      }

      if (block.type === 'paragraph') {
        htmlParts.push(`<p>${renderInline(block.text)}</p>`);
        if (opts.blankLineBetweenParas && idx + 1 < parsed.blocks.length) {
          const next = parsed.blocks[idx + 1];
          if (next.type === 'paragraph') {
            htmlParts.push('<p><br></p>');
          }
        }
      }
    }

    return htmlParts.join('');
  }

  /**
   * 匹配本地 FileList 与 Markdown 中的图片引用
   * 优先级（均以后导入者覆盖先导入者，防串用旧篇同名图）：
   * 1. 相对路径后缀匹配 > 2. 精确文件名匹配 > 3. 忽略大小写文件名匹配
   */
  function matchLocalImages(mdImages, localFiles) {
    const files = Array.from(localFiles || []);
    const relEntries = [];
    const byName = new Map();
    const byLower = new Map();

    for (const f of files) {
      const rel = String(f.webkitRelativePath || f.name || '').replace(/\\/g, '/');
      relEntries.push([rel, f]);
      byName.set(f.name, f);
      byLower.set(f.name.toLowerCase(), f);
    }

    const matched = new Map();
    const missing = [];

    for (const img of mdImages || []) {
      let hit = null;
      // 倒序遍历，确保最新导入目录的同名图优先命中
      for (let k = relEntries.length - 1; k >= 0; k -= 1) {
        const [rel, f] = relEntries[k];
        if (rel === img.normalizedPath || rel.endsWith(`/${img.normalizedPath}`)) {
          hit = f;
          break;
        }
      }
      if (!hit && byName.has(img.basename)) {
        hit = byName.get(img.basename);
      }
      if (!hit && byLower.has(img.basename.toLowerCase())) {
        hit = byLower.get(img.basename.toLowerCase());
      }

      if (hit) {
        matched.set(img.index, hit);
      } else {
        missing.push(img);
      }
    }

    return { matched, missing };
  }

  const api = {
    MIDDLE_PARAMS,
    SMALL_PARAMS,
    LEOSENA_TITLE_PREFIX,
    truncateCodePoints,
    escapeHtml,
    isSafeHttpUrl,
    ensureLeosenaTitlePrefix,
    parseImageLine,
    normalizeImagePath,
    renderInline,
    hasLeadingDisclaimer,
    parseMarkdown,
    buildImageTag,
    renderLofterHtml,
    matchLocalImages,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.LofterMdParser = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
