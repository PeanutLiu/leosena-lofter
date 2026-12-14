/**
 * 雷泉 LOFTER 图文发文助手 - 本地发前高危词自检模块
 * - 100% 纯离线本地检测，不发送任何稿件文本到外部服务器
 * - 覆盖文章标题、正文段落、小标题、引用块及图片图注
 */
(function (root) {
  'use strict';

  const DEFAULT_RISK_WORDS = [
    '做爱', '性交', '高潮', '射精', '阴茎', '阴道', '乳头', '性器',
    '抽插', '肉棒', '淫水', '龟头', '精液', '口交', '肛交', '操死',
    '自杀', '割腕', '跳楼', '毒品', '海洛因', '冰毒', '大麻',
  ];

  function scanTextItem(text, words, location, blockIndex, findings) {
    if (!text) return;
    for (const word of words) {
      let pos = text.indexOf(word);
      while (pos !== -1) {
        const start = Math.max(0, pos - 14);
        const end = Math.min(text.length, pos + word.length + 14);
        const snippet =
          (start > 0 ? '…' : '') +
          text.slice(start, end) +
          (end < text.length ? '…' : '');
        findings.push({
          word,
          location,
          blockIndex,
          snippet,
        });
        pos = text.indexOf(word, pos + word.length);
      }
    }
  }

  /**
   * 扫描结构化文档（标题 + 正文块 + 图片图注）
   * @param {{ title?: string, blocks?: Array<object> }} doc
   * @param {string[]} [customWords=[]]
   */
  function scanDocument(doc, customWords) {
    const words = Array.from(
      new Set(
        DEFAULT_RISK_WORDS.concat(customWords || [])
          .map((w) => String(w || '').trim())
          .filter(Boolean)
      )
    );
    const findings = [];

    if (doc && doc.title) {
      scanTextItem(String(doc.title), words, '标题', -1, findings);
    }

    const blocks = (doc && doc.blocks) || [];
    for (let idx = 0; idx < blocks.length; idx += 1) {
      const b = blocks[idx];
      if (!b) continue;
      if (b.text) {
        scanTextItem(String(b.text), words, b.type === 'heading' ? '小标题' : '正文', idx, findings);
      }
      if (b.type === 'image') {
        if (b.caption) scanTextItem(String(b.caption), words, '图注', idx, findings);
        if (b.alt && b.alt !== b.caption) scanTextItem(String(b.alt), words, '图片说明', idx, findings);
      }
    }

    return {
      totalHits: findings.length,
      findings,
    };
  }

  /**
   * 向下兼容：直接传入 blocks 数组扫描
   */
  function scanBlocks(blocks, customWords) {
    return scanDocument({ blocks }, customWords);
  }

  const api = {
    DEFAULT_RISK_WORDS,
    scanDocument,
    scanBlocks,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.LofterSensitiveCheck = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
