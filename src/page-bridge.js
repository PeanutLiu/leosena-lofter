/**
 * 雷泉 LOFTER 图文发文助手 - 页面主世界桥接脚本（注入 www.lofter.com，world: "MAIN"）
 * 安全机制：
 * 1. 仅当扩展显式开启单次传图拦截窗口时，拦截 <input type="file"> 的 .click()，注入白名单位图文件（免弹系统文件框）。
 * 2. 优先使用标准 inputEl.files = dt.files 赋值，绝不永久遮蔽原型链 setter；15 秒自动超时解绑。
 * 3. 长文章 UEditor 写入前进行 DOM 白名单标签/属性净化，杜绝原始脚本或事件属性注入。
 * 4. 所有操作仅发生在当前浏览器本地标签页，不发往任何外部服务器。
 */
(function () {
  'use strict';

  if (window.__LEOSENA_LOFTER_BRIDGE_INSTALLED__) return;
  window.__LEOSENA_LOFTER_BRIDGE_INSTALLED__ = true;

  const BRIDGE_EVENT_REQ = 'LSL_BRIDGE_REQUEST';
  const BRIDGE_EVENT_RES = 'LSL_BRIDGE_RESPONSE';
  const BRIDGE_EVENT_INJECT = 'LSL_BRIDGE_INJECT_RESULT';

  // 严格位图白名单（排除可带脚本的 svg+xml 及非 base64 DataURL）
  const BITMAP_DATA_URL_RE = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
  const ALLOWED_TAGS = new Set(['P', 'BR', 'STRONG', 'EM', 'S', 'BLOCKQUOTE', 'IMG']);

  let pendingFilePayload = null;
  let pendingTimeoutId = null;

  function clearPending() {
    pendingFilePayload = null;
    if (pendingTimeoutId) {
      clearTimeout(pendingTimeoutId);
      pendingTimeoutId = null;
    }
  }

  function dataUrlToFile(dataUrl, filename, mimeType) {
    const parts = String(dataUrl || '').split(',');
    const header = parts[0] || '';
    const base64 = parts[1] || '';
    const inferredMime = (header.match(/data:([^;]+);/) || [])[1] || mimeType || 'image/jpeg';
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], filename, { type: inferredMime, lastModified: Date.now() });
  }

  function feedFileInput(inputEl, payload, win) {
    const targetWin = win || window;
    const file = dataUrlToFile(payload.dataUrl, payload.name, payload.type);
    const dt = new targetWin.DataTransfer();
    dt.items.add(file);

    let usedDefineProp = false;
    try {
      // 优先标准赋值，避免在复用节点上永久遮蔽原生 files setter
      inputEl.files = dt.files;
    } catch (_) {
      Object.defineProperty(inputEl, 'files', {
        configurable: true,
        writable: true,
        value: dt.files,
      });
      usedDefineProp = true;
    }

    inputEl.dispatchEvent(new targetWin.Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new targetWin.Event('change', { bubbles: true }));

    if (usedDefineProp) {
      // 异步事件处理后恢复原型链，避免破坏后续手动选图
      setTimeout(() => {
        try {
          delete inputEl.files;
        } catch (_) {
          // 忽略
        }
      }, 0);
    }
  }

  function emitResponse(detail) {
    window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_RES, { detail }));
  }

  function emitInjectResult(detail) {
    window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_INJECT, { detail }));
  }

  /**
   * DOM 白名单清洗器：仅保留安全排版标签与 HTTPS 图片属性
   */
  function sanitizeEditorHtml(rawHtml) {
    const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
    const outDoc = document.implementation.createHTMLDocument('');
    const container = outDoc.createElement('div');

    function cloneSafe(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        return outDoc.createTextNode(node.nodeValue || '');
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return null;
      }
      const tag = node.tagName.toUpperCase();
      if (!ALLOWED_TAGS.has(tag)) {
        // 不在白名单中的标签剥离标签外壳，保留纯文本子节点（脚本/样式整块丢弃）
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME' || tag === 'OBJECT' || tag === 'EMBED') {
          return null;
        }
        const frag = outDoc.createDocumentFragment();
        for (const child of Array.from(node.childNodes)) {
          const safeChild = cloneSafe(child);
          if (safeChild) frag.appendChild(safeChild);
        }
        return frag;
      }

      const el = outDoc.createElement(tag.toLowerCase());
      if (tag === 'IMG') {
        const src = (node.getAttribute('src') || '').trim();
        if (!/^https?:\/\/[^\s"'<>]+$/i.test(src)) return null;
        el.setAttribute('src', src);
        const alt = node.getAttribute('alt');
        const title = node.getAttribute('title');
        if (alt) el.setAttribute('alt', alt);
        if (title) el.setAttribute('title', title);
        return el;
      }

      for (const child of Array.from(node.childNodes)) {
        const safeChild = cloneSafe(child);
        if (safeChild) el.appendChild(safeChild);
      }
      return el;
    }

    for (const child of Array.from(doc.body.childNodes)) {
      const safeNode = cloneSafe(child);
      if (safeNode) container.appendChild(safeNode);
    }
    return container.innerHTML;
  }

  const origInputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function (...args) {
    if (pendingFilePayload && this.type === 'file') {
      const payload = pendingFilePayload;
      clearPending();
      try {
        feedFileInput(this, payload, window);
        emitInjectResult({ reqId: payload.reqId, ok: true, injected: true });
      } catch (err) {
        emitInjectResult({ reqId: payload.reqId, ok: false, error: String(err) });
      }
      return;
    }
    return origInputClick.apply(this, args);
  };

  function findLongImageDialogIframe() {
    return (
      document.getElementById('edui40_iframe') ||
      document.querySelector('iframe[src*="loftimage.html"]') ||
      null
    );
  }

  function patchSameOriginIframe(iframeEl) {
    try {
      const win = iframeEl && iframeEl.contentWindow;
      if (!win || !win.HTMLInputElement || win.__LSL_INPUT_PATCHED__) return;
      win.__LSL_INPUT_PATCHED__ = true;
      const orig = win.HTMLInputElement.prototype.click;
      win.HTMLInputElement.prototype.click = function (...args) {
        if (pendingFilePayload && this.type === 'file') {
          const payload = pendingFilePayload;
          clearPending();
          try {
            feedFileInput(this, payload, win);
            emitInjectResult({ reqId: payload.reqId, ok: true, injected: true, inSubframe: true });
          } catch (err) {
            emitInjectResult({ reqId: payload.reqId, ok: false, error: String(err) });
          }
          return;
        }
        return orig.apply(this, args);
      };
    } catch (_) {
      // 跨域 iframe 自动忽略
    }
  }

  window.addEventListener(BRIDGE_EVENT_REQ, (ev) => {
    const detail = (ev && ev.detail) || {};
    const { reqId, action } = detail;
    if (!reqId || typeof action !== 'string') return;

    if (action === 'ARM_FILE_UPLOAD') {
      clearPending();
      if (typeof detail.dataUrl !== 'string' || !BITMAP_DATA_URL_RE.test(detail.dataUrl)) {
        emitResponse({ reqId, ok: false, error: '仅允许注入合法 PNG/JPG/WEBP/GIF Base64 位图' });
        return;
      }
      pendingFilePayload = {
        reqId,
        name: String(detail.name || 'image.jpg'),
        type: String(detail.type || 'image/jpeg'),
        dataUrl: detail.dataUrl,
      };
      pendingTimeoutId = setTimeout(clearPending, 15000);

      const dialogIframe = findLongImageDialogIframe();
      if (dialogIframe) patchSameOriginIframe(dialogIframe);

      emitResponse({ reqId, ok: true, armed: true });
      return;
    }

    if (action === 'DISARM_FILE_UPLOAD') {
      clearPending();
      emitResponse({ reqId, ok: true, disarmed: true });
      return;
    }

    if (action === 'SET_UEDITOR_CONTENT') {
      try {
        const cleanHtml = sanitizeEditorHtml(typeof detail.html === 'string' ? detail.html : '');
        let done = false;
        if (window.$EDITORUI && window.$EDITORUI.edui1 && window.$EDITORUI.edui1.editor) {
          window.$EDITORUI.edui1.editor.setContent(cleanHtml);
          done = true;
        } else if (window.UE && typeof window.UE.getEditor === 'function') {
          window.UE.getEditor('myEditor').setContent(cleanHtml);
          done = true;
        } else {
          const iframe = document.getElementById('baidu_editor_0');
          if (iframe && iframe.contentDocument && iframe.contentDocument.body) {
            iframe.contentDocument.body.innerHTML = cleanHtml;
            done = true;
          }
        }
        const label = document.getElementById('textIntroLabel');
        if (label) label.style.display = 'none';
        emitResponse({ reqId, ok: done, error: done ? '' : '未找到长文章 UEditor 实例' });
      } catch (err) {
        emitResponse({ reqId, ok: false, error: String(err) });
      }
      return;
    }

    if (action === 'GET_UEDITOR_STATE') {
      try {
        const iframe = document.getElementById('baidu_editor_0');
        const body = iframe && iframe.contentDocument && iframe.contentDocument.body;
        const srcs = body
          ? Array.from(body.querySelectorAll('img')).map((im) => im.getAttribute('src') || '')
          : [];
        const textLen = body ? (body.innerText || '').trim().length : 0;
        emitResponse({ reqId, ok: true, srcs, textLen });
      } catch (err) {
        emitResponse({ reqId, ok: false, error: String(err) });
      }
      return;
    }

    if (action === 'PATCH_LONG_IMAGE_IFRAME') {
      const dialogIframe = findLongImageDialogIframe();
      if (dialogIframe) patchSameOriginIframe(dialogIframe);
      emitResponse({ reqId, ok: Boolean(dialogIframe) });
    }
  });
})();
