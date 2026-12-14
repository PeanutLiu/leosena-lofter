/**
 * 雷泉 LOFTER 图文发文助手 - 页面主世界桥接脚本（注入 www.lofter.com，world: "MAIN"）
 * 安全机制：
 * 1. 仅当扩展显式开启单次传图拦截窗口时，通过五路协同钩子拦截动态或静态 <input type="file"> 触发：
 *    - HTMLElement.prototype.click / HTMLInputElement.prototype.click
 *    - HTMLInputElement.prototype.showPicker
 *    - EventTarget.prototype.dispatchEvent (click)
 *    - document.body MutationObserver 捕获动态插入的 <input type="file">
 * 2. 优先使用标准 inputEl.files = dt.files 赋值，绝不永久遮蔽原型链 setter；15 秒自动超时解绑。
 * 3. 长文章 UEditor 写入前进行 DOM 白名单标签/属性净化，杜绝原始脚本或事件属性注入。
 */
(function () {
  'use strict';

  if (window.__LEOSENA_LOFTER_BRIDGE_INSTALLED__) return;
  window.__LEOSENA_LOFTER_BRIDGE_INSTALLED__ = true;

  const BRIDGE_EVENT_REQ = 'LSL_BRIDGE_REQUEST';
  const BRIDGE_EVENT_RES = 'LSL_BRIDGE_RESPONSE';
  const BRIDGE_EVENT_INJECT = 'LSL_BRIDGE_INJECT_RESULT';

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

  function emitResponse(detail) {
    window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_RES, { detail }));
  }

  function emitInjectResult(detail) {
    window.dispatchEvent(new CustomEvent(BRIDGE_EVENT_INJECT, { detail }));
  }

  function feedFileInput(inputEl, payload, win, via) {
    const targetWin = win || window;
    const file = dataUrlToFile(payload.dataUrl, payload.name, payload.type);
    const dt = new targetWin.DataTransfer();
    dt.items.add(file);

    let usedDefineProp = false;
    try {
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
      setTimeout(() => {
        try {
          delete inputEl.files;
        } catch (_) {
          // 忽略
        }
      }, 0);
    }

    emitInjectResult({ reqId: payload.reqId, ok: true, injected: true, via: via || 'click' });
  }

  function consumePendingOnFileInput(inputEl, win, via) {
    if (!pendingFilePayload) return false;
    const payload = pendingFilePayload;
    clearPending();
    try {
      feedFileInput(inputEl, payload, win || window, via);
    } catch (err) {
      emitInjectResult({ reqId: payload.reqId, ok: false, error: String(err), via });
    }
    return true;
  }

  function isFileInput(el) {
    return Boolean(el && el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file');
  }

  // 路 1 & 2：同时挂钩 HTMLElement.prototype.click（标准定义处）与 HTMLInputElement.prototype.click
  const origHtmlElClick = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function (...args) {
    if (pendingFilePayload && isFileInput(this)) {
      consumePendingOnFileInput(this, window, 'HTMLElement.click');
      return;
    }
    return origHtmlElClick.apply(this, args);
  };

  if (Object.prototype.hasOwnProperty.call(HTMLInputElement.prototype, 'click')) {
    const origInputClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function (...args) {
      if (pendingFilePayload && isFileInput(this)) {
        consumePendingOnFileInput(this, window, 'HTMLInputElement.click');
        return;
      }
      return origInputClick.apply(this, args);
    };
  }

  // 路 3：挂钩 HTMLInputElement.prototype.showPicker（若浏览器支持）
  if (typeof HTMLInputElement.prototype.showPicker === 'function') {
    const origShowPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function (...args) {
      if (pendingFilePayload && isFileInput(this)) {
        consumePendingOnFileInput(this, window, 'showPicker');
        return;
      }
      return origShowPicker.apply(this, args);
    };
  }

  // 路 4：挂钩 EventTarget.prototype.dispatchEvent，捕获通过 MouseEvent('click') 触发的文件框
  const origDispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    if (
      pendingFilePayload &&
      event &&
      event.type === 'click' &&
      isFileInput(this)
    ) {
      consumePendingOnFileInput(this, window, 'dispatchEvent.click');
      return true;
    }
    return origDispatch.call(this, event);
  };

  // 路 5：监听 document.body 动态插入的新 <input type="file"> 兜底（若未走上述 4 路，80ms 后自动注入）
  function startBodyFileObserver() {
    if (!document.body || window.__LSL_BODY_OBSERVER__) return;
    const obs = new MutationObserver((mutations) => {
      if (!pendingFilePayload) return;
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes || [])) {
          if (!node || node.nodeType !== 1) continue;
          const fileInput = isFileInput(node) ? node : node.querySelector && node.querySelector('input[type="file"]');
          if (fileInput) {
            const targetReqId = pendingFilePayload.reqId;
            setTimeout(() => {
              if (pendingFilePayload && pendingFilePayload.reqId === targetReqId) {
                consumePendingOnFileInput(fileInput, window, 'MutationObserver');
              }
            }, 80);
            return;
          }
        }
      }
    });
    obs.observe(document.body, { childList: true, subtree: true });
    window.__LSL_BODY_OBSERVER__ = obs;
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startBodyFileObserver, { once: true });
  } else {
    startBodyFileObserver();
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
      if (!win || !win.HTMLElement || win.__LSL_INPUT_PATCHED__) return;
      win.__LSL_INPUT_PATCHED__ = true;
      const orig = win.HTMLElement.prototype.click;
      win.HTMLElement.prototype.click = function (...args) {
        if (pendingFilePayload && isFileInput(this)) {
          consumePendingOnFileInput(this, win, 'subframe.HTMLElement.click');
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

    if (action === 'DROP_FILE_TO_UPLOADER') {
      try {
        if (typeof detail.dataUrl !== 'string' || !BITMAP_DATA_URL_RE.test(detail.dataUrl)) {
          emitResponse({ reqId, ok: false, error: '仅允许注入合法 PNG/JPG/WEBP/GIF Base64 位图' });
          return;
        }
        // 查找文字弹窗工具栏内可见的 .nw-dark-preserve 选图组件（原生绑定 onDrop: selectFileHandler）
        const triggers = Array.from(
          document.querySelectorAll('div.nw-dark-preserve[aria-hidden="true"], div.nw-dark-preserve')
        ).filter((el) => el.offsetParent !== null);
        const target = triggers[0] || null;
        if (!target) {
          emitResponse({ reqId, ok: false, error: '未找到可见的上传触发层 (.nw-dark-preserve)' });
          return;
        }
        const file = dataUrlToFile(
          detail.dataUrl,
          String(detail.name || 'image.jpg'),
          String(detail.type || 'image/jpeg')
        );
        const dt = new DataTransfer();
        dt.items.add(file);

        for (const evtName of ['dragenter', 'dragover', 'drop']) {
          const evObj = new DragEvent(evtName, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          });
          target.dispatchEvent(evObj);
        }
        emitResponse({ reqId, ok: true, dropped: true });
      } catch (err) {
        emitResponse({ reqId, ok: false, error: String(err) });
      }
      return;
    }

    if (action === 'ARM_FILE_UPLOAD') {
      startBodyFileObserver();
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
