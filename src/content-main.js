/**
 * 雷泉 LOFTER 图文发文助手 (leosena-lofter) - 主控面板与自动填文/传图调度器
 * - 面向月永雷欧 × 濑名泉（レオ泉 / 狮心组）同人创作者
 * - 支持 LOFTER「文字」弹窗 (#publish=text) 与「长文章」页 (/blog/<id>/new/long/)
 * - 纯本地运行，绝不自动点击“发布”按钮，编辑已有旧稿时强制二次确认防误覆盖
 */
(function () {
  'use strict';

  if (window.__LEOSENA_LOFTER_MAIN_INSTALLED__) return;
  window.__LEOSENA_LOFTER_MAIN_INSTALLED__ = true;

  const Parser = window.LofterMdParser;
  const SensitiveCheck = window.LofterSensitiveCheck;

  const STORAGE_KEY = 'leosena_lofter_settings_v1';
  const BRIDGE_EVENT_REQ = 'LSL_BRIDGE_REQUEST';
  const BRIDGE_EVENT_RES = 'LSL_BRIDGE_RESPONSE';
  const BRIDGE_EVENT_INJECT = 'LSL_BRIDGE_INJECT_RESULT';
  const FRAME_ORIGIN = 'https://lofter.lf127.net';
  const MAX_TEXT_FILE_BYTES = 5 * 1024 * 1024;
  const MAX_IMG_FILE_BYTES = 20 * 1024 * 1024;

  // 通用开源默认排雷前缀（用户可在面板自行改写）
  const DEFAULT_DISCLAIMER = 'CP向非乙女向 狮心组 499 OOC致歉';

  const DEFAULT_PRESETS = [
    {
      id: 'leosena_std',
      name: '雷泉标准 (9)',
      builtin: true,
      tags: ['月永雷欧', 'レオ泉', '濑名泉', '偶像梦幻祭', '同人文', '小说', '偶像梦幻祭2', 'CP', '原创'],
    },
    {
      id: 'leosena_star',
      name: '雷泉+新星太太 (10)',
      builtin: true,
      tags: ['月永雷欧', 'レオ泉', '濑名泉', '偶像梦幻祭', '同人文', '小说', '偶像梦幻祭2', 'CP', '原创', '新星太太'],
    },
    {
      id: 'leosena_lionheart',
      name: '狮心组拓展 (10)',
      builtin: true,
      tags: ['月永雷欧', 'レオ泉', '濑名泉', '狮心组', '偶像梦幻祭', '偶像梦幻祭2', '同人文', '小说', 'CP', '原创'],
    },
  ];

  const state = {
    open: false,
    mdFileList: [],
    activeMdIndex: 0,
    mdFileName: '',
    parsed: null,
    localFiles: [],
    imageMatch: { matched: new Map(), missing: [] },
    titleOverride: '',
    titleEdited: false,
    leadOverride: '',
    leadEdited: false,
    options: {
      includeImages: true,
      includeCaptions: true,
      boldHeadings: true,
      blankLineBetweenParas: false,
      prependDisclaimer: false,
      autoSaveDraft: false,
    },
    disclaimerText: DEFAULT_DISCLAIMER,
    presets: DEFAULT_PRESETS.slice(),
    activePresetId: 'leosena_std',
    currentTagsText: DEFAULT_PRESETS[0].tags.join(', '),
    customRiskWordsText: '',
    calibratedImgBtnIndex: 4,
    running: false,
    taggingBusy: false,
    cancelRequested: false,
    logs: [],
  };

  let saveTimer = null;
  let activeCalibrateCleanup = null;
  let activeUploadWaiter = null;
  const consumedUploadKeys = new Set();

  // ==================== 通用工具 ====================

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function inferImageMime(file) {
    if (file && /^image\/(?:png|jpe?g|webp|gif)$/i.test(file.type || '')) {
      return file.type;
    }
    const name = String((file && file.name) || '').toLowerCase();
    if (name.endsWith('.png')) return 'image/png';
    if (name.endsWith('.webp')) return 'image/webp';
    if (name.endsWith('.gif')) return 'image/gif';
    return 'image/jpeg';
  }

  function fileToBitmapDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (file.size > MAX_IMG_FILE_BYTES) {
        reject(new Error(`图片 ${file.name} 超过 20MB 上限`));
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        let raw = String(reader.result || '');
        const mime = inferImageMime(file);
        // 兼容 Windows 无 MIME 的 .webp 等文件产生 application/octet-stream DataURL
        if (raw.startsWith('data:application/octet-stream;base64,') || raw.startsWith('data:;base64,')) {
          raw = raw.replace(/^data:[^;]*;base64,/i, `data:${mime};base64,`);
        }
        resolve({ dataUrl: raw, mime });
      };
      reader.onerror = () => reject(reader.error || new Error('读取本地图片失败'));
      reader.readAsDataURL(file);
    });
  }

  function callBridge(action, payload) {
    return new Promise((resolve, reject) => {
      const reqId = `lsl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          window.removeEventListener(BRIDGE_EVENT_RES, onRes);
          reject(new Error(`页面桥接超时: ${action}`));
        }
      }, 10000);

      function onRes(ev) {
        const detail = (ev && ev.detail) || {};
        if (detail.reqId !== reqId) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener(BRIDGE_EVENT_RES, onRes);
        resolve(detail);
      }

      window.addEventListener(BRIDGE_EVENT_RES, onRes);
      window.dispatchEvent(
        new CustomEvent(BRIDGE_EVENT_REQ, {
          detail: Object.assign({ reqId, action }, payload || {}),
        })
      );
    });
  }

  function setNativeInputValue(el, value) {
    if (!el) return;
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function parseTagsList(raw) {
    const seen = new Set();
    const out = [];
    for (const part of String(raw || '').split(/[,，、\n\r]+/)) {
      const cleaned = Parser.truncateCodePoints(part.replace(/^#+/, '').trim(), 20);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
    return out;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.offsetParent === null) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // ==================== 本地持久化（白名单校验 + 防抖） ====================

  function loadSettings() {
    return new Promise((resolve) => {
      if (!chrome?.storage?.local) {
        resolve();
        return;
      }
      chrome.storage.local.get([STORAGE_KEY], (res) => {
        const saved = res && res[STORAGE_KEY];
        if (saved && typeof saved === 'object') {
          if (Array.isArray(saved.presets)) {
            // 始终保留内置预设，叠加合法的用户自定义预设
            const customPresets = saved.presets.filter(
              (p) =>
                p &&
                typeof p.id === 'string' &&
                typeof p.name === 'string' &&
                !p.builtin &&
                Array.isArray(p.tags) &&
                p.tags.every((t) => typeof t === 'string')
            );
            state.presets = DEFAULT_PRESETS.concat(customPresets);
          }
          if (typeof saved.activePresetId === 'string') state.activePresetId = saved.activePresetId;
          if (typeof saved.currentTagsText === 'string') state.currentTagsText = saved.currentTagsText;
          if (typeof saved.disclaimerText === 'string' && saved.disclaimerText.trim()) {
            state.disclaimerText = saved.disclaimerText;
          }
          if (typeof saved.customRiskWordsText === 'string') state.customRiskWordsText = saved.customRiskWordsText;
          if (typeof saved.calibratedImgBtnIndex === 'number' && Number.isInteger(saved.calibratedImgBtnIndex)) {
            state.calibratedImgBtnIndex = Math.max(0, Math.min(14, saved.calibratedImgBtnIndex));
          }
          if (saved.options && typeof saved.options === 'object') {
            for (const key of Object.keys(state.options)) {
              if (typeof saved.options[key] === 'boolean') {
                state.options[key] = saved.options[key];
              }
            }
          }
        }
        resolve();
      });
    });
  }

  function saveSettingsNow() {
    if (!chrome?.storage?.local) return;
    chrome.storage.local.set({
      [STORAGE_KEY]: {
        presets: state.presets,
        activePresetId: state.activePresetId,
        currentTagsText: state.currentTagsText,
        disclaimerText: state.disclaimerText,
        customRiskWordsText: state.customRiskWordsText,
        calibratedImgBtnIndex: state.calibratedImgBtnIndex,
        options: state.options,
      },
    });
  }

  function saveSettingsDebounced() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveSettingsNow();
    }, 300);
  }

  // ==================== LOFTER 页面模式与控件查找 ====================

  function detectEditorMode() {
    if (/\/blog\/[^/]+\/new\/long/i.test(location.pathname) || document.getElementById('baidu_editor_0')) {
      return 'long';
    }
    return findTextEditorIframe() ? 'text' : 'none';
  }

  function findTextEditorIframe() {
    const iframes = Array.from(document.querySelectorAll('iframe'));
    // 严格要求可见，防止关闭弹窗后误命中隐藏的旧 iframe
    return (
      iframes.find(
        (f) =>
          (f.title === 'editor' || /pc-publish\.html/i.test(f.src || '')) &&
          isElementVisible(f)
      ) || null
    );
  }

  function findTextModalRoot() {
    const iframe = findTextEditorIframe();
    if (!iframe) return null;
    let node = iframe.parentElement;
    while (node && node !== document.body) {
      if (node.querySelector('input[placeholder*="标题"]')) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  function resolveImageUploadTrigger(btn) {
    if (!btn) return null;
    // LOFTER 文字弹窗的 React onClick/onDrop 真正绑在图片按钮内部的 .nw-dark-preserve 透明覆盖层上
    if (btn.classList && btn.classList.contains('nw-dark-preserve')) {
      return btn;
    }
    return btn.querySelector('.nw-dark-preserve[aria-hidden="true"], .nw-dark-preserve') || btn;
  }

  function findTextToolbarImageButton() {
    const root = findTextModalRoot();
    if (!root) return null;

    // 策略 0：最稳特征——LOFTER 文字弹窗工具栏里只有图片上传按钮内含 .nw-dark-preserve 透明选图触发层
    const knownBar = root.querySelector('div[class*="cSDVDhc-EThw0HXGKoiv4g"]');
    if (knownBar && isElementVisible(knownBar)) {
      const directTrigger = knownBar.querySelector('.nw-dark-preserve[aria-hidden="true"], .nw-dark-preserve');
      if (directTrigger && state.calibratedImgBtnIndex === 4) {
        return directTrigger;
      }
      const items = Array.from(knownBar.children).filter((el) => el.tagName === 'DIV');
      if (items.length > state.calibratedImgBtnIndex && items[state.calibratedImgBtnIndex]) {
        return resolveImageUploadTrigger(items[state.calibratedImgBtnIndex]);
      }
      if (directTrigger) return directTrigger;
    }

    // 策略 1：整个弹窗内直接定位工具栏里的 .nw-dark-preserve 选图触发层
    const modalTrigger = root.querySelector('.nw-dark-preserve[aria-hidden="true"]');
    if (modalTrigger && isElementVisible(modalTrigger)) {
      return modalTrigger;
    }

    // 策略 2：通用启发式匹配（应对未来前端大改版）
    const candidates = Array.from(root.querySelectorAll('div')).filter((div) => {
      if (!isElementVisible(div)) return false;
      const divChildren = Array.from(div.children).filter((c) => c.tagName === 'DIV');
      if (divChildren.length < 8 || divChildren.length > 14) return false;
      if (div.querySelectorAll('svg').length < 8) return false;
      const rect = div.getBoundingClientRect();
      return rect.width > 200 && rect.height >= 20 && rect.height <= 90;
    });

    if (candidates.length > 0) {
      const iframe = findTextEditorIframe();
      const iframeTop = iframe ? iframe.getBoundingClientRect().top : 99999;
      candidates.sort((a, b) => {
        const da = Math.abs(iframeTop - a.getBoundingClientRect().bottom);
        const db = Math.abs(iframeTop - b.getBoundingClientRect().bottom);
        return da - db;
      });
      const toolbar = candidates[0];
      const divItems = Array.from(toolbar.children).filter((c) => c.tagName === 'DIV');
      const idx = Math.min(Math.max(0, state.calibratedImgBtnIndex), divItems.length - 1);
      return resolveImageUploadTrigger(divItems[idx] || null);
    }
    return null;
  }

  function clickToolbarButton(el) {
    const target = resolveImageUploadTrigger(el);
    if (!target) return;
    target.click();
  }

  function findDraftButton() {
    const root = findTextModalRoot();
    if (!root) return null;
    const btns = Array.from(root.querySelectorAll('button, span[role="button"], a'));
    return (
      btns.find((b) => {
        if (!isElementVisible(b)) return false;
        const txt = (b.textContent || '').trim();
        return /存为草稿|保存草稿/.test(txt) && !/发布/.test(txt);
      }) || null
    );
  }

  // ==================== 跨帧握手与上传回调（严格校验 origin + source） ====================

  function pingTextEditorFrame(iframe, timeoutMs) {
    return new Promise((resolve) => {
      if (!iframe || !iframe.contentWindow) {
        resolve(null);
        return;
      }
      const targetWin = iframe.contentWindow;
      const reqId = `ping_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          window.removeEventListener('message', onMsg);
          resolve(null);
        }
      }, timeoutMs || 1200);

      function onMsg(ev) {
        if (!ev || ev.origin !== FRAME_ORIGIN || ev.source !== targetWin) return;
        const data = ev.data;
        if (data && data.__LSL_FRAME_MSG__ && data.type === 'PONG' && data.payload?.reqId === reqId) {
          settled = true;
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(data.payload);
        }
      }

      window.addEventListener('message', onMsg);
      targetWin.postMessage({ __LSL_CMD__: 'PING', reqId }, FRAME_ORIGIN);
    });
  }

  function syncTextEditorFrame(iframe, timeoutMs) {
    return new Promise((resolve) => {
      if (!iframe || !iframe.contentWindow) {
        resolve(false);
        return;
      }
      const targetWin = iframe.contentWindow;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          window.removeEventListener('message', onMsg);
          resolve(false);
        }
      }, timeoutMs || 1500);

      function onMsg(ev) {
        if (!ev || ev.origin !== FRAME_ORIGIN || ev.source !== targetWin) return;
        const data = ev.data;
        if (data && data.__LSL_FRAME_MSG__ && data.type === 'SYNC_DONE') {
          settled = true;
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(Boolean(data.payload && data.payload.ok));
        }
      }

      window.addEventListener('message', onMsg);
      targetWin.postMessage({ __LSL_CMD__: 'SYNC_AFTER_SET_CONTENT' }, FRAME_ORIGIN);
    });
  }

  function cancelActiveUploadWaiter(reason) {
    if (!activeUploadWaiter) return;
    const w = activeUploadWaiter;
    activeUploadWaiter = null;
    w.abort(reason || '已手动中止任务');
  }

  function createUploadCallbackWaiter(targetWin, timeoutMs) {
    let settled = false;
    let timer = null;
    let started = false;
    let resolveFn = null;
    let rejectFn = null;
    let startListeners = [];

    function cleanup() {
      if (timer) clearTimeout(timer);
      startListeners = [];
      window.removeEventListener('message', onFrameMsg);
      window.removeEventListener(BRIDGE_EVENT_INJECT, onInjectRes);
      if (activeUploadWaiter && activeUploadWaiter.cleanup === cleanup) {
        activeUploadWaiter = null;
      }
    }

    function markStarted(via) {
      if (started) return;
      started = true;
      appendLog(`  ↳ 已触发上传 (${via})，等待图床返回…`);
      for (const fn of startListeners) fn(true);
      startListeners = [];
    }

    function onFrameMsg(ev) {
      if (settled || !ev || ev.origin !== FRAME_ORIGIN || ev.source !== targetWin) return;
      const data = ev.data;
      if (!data || !data.__LSL_FRAME_MSG__) return;

      if (data.type === 'UPLOAD_STARTED' || data.type === 'UPLOAD_PROGRESS') {
        markStarted(data.type === 'UPLOAD_STARTED' ? 'editor-image' : 'progress');
        return;
      }
      if (data.type !== 'UPLOAD_CALLBACK') return;

      const payload = data.payload || {};
      if (payload.key && consumedUploadKeys.has(payload.key)) return;
      if (payload.key) consumedUploadKeys.add(payload.key);
      markStarted('callback');
      settled = true;
      cleanup();
      resolveFn(payload);
    }

    function onInjectRes(ev) {
      if (settled) return;
      const detail = (ev && ev.detail) || {};
      if (detail.ok && detail.injected) {
        markStarted(detail.via || 'file-hook');
      } else if (detail.ok === false) {
        settled = true;
        cleanup();
        rejectFn(new Error(`文件注入失败：${detail.error || '未知异常'}`));
      }
    }

    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
      window.addEventListener('message', onFrameMsg);
      window.addEventListener(BRIDGE_EVENT_INJECT, onInjectRes);

      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error('等待 LOFTER 图床回调超时'));
        }
      }, timeoutMs || 30000);
    });

    function waitStarted(ms) {
      if (started || settled) return Promise.resolve(true);
      return new Promise((resolve) => {
        let done = false;
        const t = setTimeout(() => {
          if (!done) {
            done = true;
            resolve(started || settled);
          }
        }, ms);
        startListeners.push(() => {
          if (!done) {
            done = true;
            clearTimeout(t);
            resolve(true);
          }
        });
      });
    }

    activeUploadWaiter = {
      cleanup,
      abort: (msg) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn(new Error(msg));
      },
    };

    return { promise, cleanup, waitStarted, isStarted: () => started };
  }

  // ==================== 文字弹窗模式执行流 ====================

  async function uploadSingleImageInTextMode(file) {
    const iframe = findTextEditorIframe();
    if (!iframe || !iframe.contentWindow) {
      throw new Error('未检测到可见的「文字」发文弹窗，请先点击顶部“文字”打开编辑框');
    }
    const imgBtn = findTextToolbarImageButton();
    if (!imgBtn) {
      throw new Error('未找到工具栏图片按钮，请点底部“校准传图按钮”手动指定');
    }

    const { dataUrl, mime } = await fileToBitmapDataUrl(file);
    let waiter = null;

    try {
      iframe.contentWindow.postMessage({ name: 'commandHandler', command: { type: 'focus' } }, FRAME_ORIGIN);
      await sleep(120);
      if (state.cancelRequested) throw new Error('已手动中止任务');

      waiter = createUploadCallbackWaiter(iframe.contentWindow, 30000);

      // 通道 A（优先）：通过官方 onDrop: selectFileHandler 零弹窗直投，避免系统文件框及“点两次”延迟
      const dropRes = await callBridge('DROP_FILE_TO_UPLOADER', {
        name: file.name,
        type: mime,
        dataUrl,
      });

      let started = false;
      if (dropRes && dropRes.ok && dropRes.dropped) {
        started = await waiter.waitStarted(1800);
      }

      // 通道 B（自动兜底）：若直投未触发入队，自动切换点击 .nw-dark-preserve + 间隔补点第二次
      if (!started && !state.cancelRequested) {
        const armRes = await callBridge('ARM_FILE_UPLOAD', {
          name: file.name,
          type: mime,
          dataUrl,
        });
        if (!armRes.ok) {
          throw new Error(armRes.error || '未能启用本地图片注入通道');
        }

        clickToolbarButton(imgBtn);
        started = await waiter.waitStarted(600);

        if (!started && !state.cancelRequested) {
          // 实测部分情况下首次点击后需稍等再点第二次才唤醒选图，自动补点一次
          await sleep(400);
          clickToolbarButton(imgBtn);
          started = await waiter.waitStarted(2800);
        }

        if (!started && !state.cancelRequested) {
          throw new Error('直投和点击均未触发 LOFTER 上传，请确认已刷新网页并打开「文字」弹窗，或点底部「校准传图按钮」');
        }
      }

      const res = await waiter.promise;
      if (!res || !Parser.isSafeHttpUrl(res.url)) {
        throw new Error('图床返回的图片 URL 无效');
      }
      return {
        url: res.url,
        width: res.width || 0,
        height: res.height || 0,
      };
    } finally {
      if (waiter) waiter.cleanup();
      await callBridge('DISARM_FILE_UPLOAD').catch(() => {});
    }
  }

  function collectExistingTagSet(tagInput) {
    const set = new Set();
    // 仅在输入框直接所属的已选标签包裹层中提取已有 tag chip，绝不误扫下方推荐标签区
    const wrapper = tagInput.parentElement && tagInput.parentElement.parentElement;
    if (!wrapper) return set;
    const nodes = wrapper.querySelectorAll('span, div');
    for (const el of nodes) {
      if (el.contains(tagInput) || el.querySelector('input')) continue;
      if (el.children.length > 2) continue;
      const raw = (el.textContent || '').replace(/[×x✕#]/g, '').trim();
      if (raw && raw.length <= 20) {
        set.add(raw.toLowerCase());
      }
    }
    return set;
  }

  async function fillTagsInTextMode(tags) {
    const root = findTextModalRoot();
    if (!root) {
      appendLog('⚠️ 未检测到可见的「文字」发文弹窗，请先打开「文字」编辑框。');
      return { added: 0, skipped: 0, ok: false };
    }
    const tagInput = root.querySelector('input[placeholder*="标签"]');
    if (!tagInput || !isElementVisible(tagInput)) {
      appendLog('⚠️ 当前弹窗中未找到标签输入框，请确认标签区已显示。');
      return { added: 0, skipped: 0, ok: false };
    }

    const existing = collectExistingTagSet(tagInput);
    let added = 0;
    let skipped = 0;

    for (const tag of tags) {
      if (existing.has(tag.toLowerCase())) {
        skipped += 1;
        continue;
      }

      tagInput.focus();
      setNativeInputValue(tagInput, tag);
      await sleep(80);
      for (const evtType of ['keydown', 'keypress', 'keyup']) {
        tagInput.dispatchEvent(
          new KeyboardEvent(evtType, {
            key: 'Enter',
            code: 'Enter',
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
          })
        );
      }
      await sleep(130);

      if (tagInput.value && tagInput.value.trim() === tag) {
        setNativeInputValue(tagInput, `${tag},`);
        await sleep(110);
      }

      // 校验是否已被编辑器消费（达到 10 标签上限时输入框不会清空）
      if (!tagInput.value || tagInput.value.trim() === '') {
        added += 1;
        existing.add(tag.toLowerCase());
      } else {
        setNativeInputValue(tagInput, '');
        appendLog(`⚠️ 标签「${tag}」未被录入（可能已达 LOFTER 10 个标签上限）。`);
        break;
      }
    }

    return { added, skipped, ok: true };
  }

  async function ensureTextEditorReady() {
    let iframe = findTextEditorIframe();
    if (!iframe) {
      const textEntry = document.querySelector('a.publishlink.n21, a[href="#publish=text"]');
      if (textEntry) {
        appendLog('正在打开 LOFTER「文字」发文弹窗…');
        textEntry.click();
      }
    }
    // 轮询等待可见 iframe 出现并与内容脚本完成 PING/PONG 握手
    for (let i = 0; i < 20; i += 1) {
      iframe = findTextEditorIframe();
      if (iframe && iframe.contentWindow) {
        const pong = await pingTextEditorFrame(iframe, 400);
        if (pong && pong.ready) {
          return { iframe, pong };
        }
      }
      await sleep(250);
    }
    return { iframe: findTextEditorIframe(), pong: null };
  }

  async function runTextModeFill() {
    const { iframe: initialIframe, pong } = await ensureTextEditorReady();
    if (!initialIframe || !initialIframe.contentWindow) {
      throw new Error('请先点击 LOFTER 顶部「文字」打开发文弹窗后再重试。');
    }

    // 编辑已有旧文/草稿防误覆盖确认
    if ((pong && (pong.textLen > 0 || pong.imgCount > 0)) || /\/edit\//i.test(location.pathname)) {
      const ok = window.confirm('检测到当前 LOFTER 编辑区已有内容，继续操作将用新稿件覆盖现有正文，确定继续吗？');
      if (!ok) {
        appendLog('已取消操作，未改动原有内容。');
        return;
      }
    }

    const root = findTextModalRoot();
    const effectiveTitle = (state.titleEdited ? state.titleOverride : state.parsed.title || '').trim();
    const titleInput = root ? root.querySelector('input[placeholder*="标题"]') : null;
    if (titleInput) {
      titleInput.focus();
      const clipped = Parser.truncateCodePoints(effectiveTitle, 50);
      setNativeInputValue(titleInput, clipped);
      if (clipped) {
        const over = Array.from(effectiveTitle).length > 50;
        appendLog(`✓ 已填入标题：${clipped}${over ? '（超50字已按字符截断）' : ''}`);
      } else {
        appendLog('✓ 已保留无标题状态。');
      }
    }

    const uploadedMap = {};
    if (state.options.includeImages && state.parsed.images.length > 0) {
      const queue = state.parsed.images
        .map((img) => ({ img, file: state.imageMatch.matched.get(img.index) }))
        .filter((x) => Boolean(x.file));

      if (queue.length === 0) {
        appendLog('⚠️ 已开启插图但尚未匹配到本地图片，本次仅填入文字。');
      } else {
        appendLog(`开始顺序上传 ${queue.length} 张配图至 LOFTER 官方图床…`);
        for (let idx = 0; idx < queue.length; idx += 1) {
          if (state.cancelRequested) throw new Error('已手动中止任务');
          const { img, file } = queue[idx];
          updateProgress((idx / queue.length) * 85, `正在上传图片 ${idx + 1}/${queue.length}：${file.name}`);
          appendLog(`[${idx + 1}/${queue.length}] 上传 ${file.name}…`);

          let uploaded = null;
          let lastErr = null;
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            if (state.cancelRequested) throw new Error('已手动中止任务');
            try {
              uploaded = await uploadSingleImageInTextMode(file);
              break;
            } catch (err) {
              lastErr = err;
              if (state.cancelRequested) throw new Error('已手动中止任务');
              if (attempt < 2) {
                appendLog(`  ↻ 第 ${attempt} 次上传失败，重试中… (${err.message})`);
                await sleep(900);
              }
            }
          }
          if (!uploaded) {
            throw new Error(`图片 ${file.name} 上传失败：${lastErr ? lastErr.message : '未知错误'}`);
          }
          uploadedMap[img.index] = uploaded;
          appendLog('  ✓ 上传成功');
          await sleep(450);
        }
      }
    }

    if (state.cancelRequested) throw new Error('已手动中止任务');

    // 重新获取当前可见 iframe，防上传期间弹窗重渲染导致旧引用失效
    const activeIframe = findTextEditorIframe();
    if (!activeIframe || !activeIframe.contentWindow) {
      throw new Error('发文弹窗似乎已被关闭，无法写入正文。');
    }

    updateProgress(90, '正在按段落精准写入整篇排版…');
    const finalHtml = Parser.renderLofterHtml(state.parsed, {
      mode: 'text',
      includeImages: state.options.includeImages,
      includeCaptions: state.options.includeCaptions,
      boldHeadings: state.options.boldHeadings,
      blankLineBetweenParas: state.options.blankLineBetweenParas,
      prependDisclaimer: state.options.prependDisclaimer,
      disclaimerText: state.disclaimerText,
      uploadedMap,
    });

    activeIframe.contentWindow.postMessage({ name: 'setEditorContent', content: finalHtml }, FRAME_ORIGIN);
    await sleep(320);
    await syncTextEditorFrame(activeIframe, 1500);
    appendLog(`✓ 正文写入完成（${state.parsed.stats.hanCount} 汉字，已插入 ${Object.keys(uploadedMap).length} 张图）`);

    const tags = parseTagsList(state.currentTagsText);
    if (tags.length > 0) {
      updateProgress(95, `正在批量填入 ${tags.length} 个雷泉 Tag…`);
      const tagRes = await fillTagsInTextMode(tags);
      if (tagRes.ok) {
        appendLog(`✓ 标签处理完成：新增 ${tagRes.added} 个${tagRes.skipped ? `，跳过已有 ${tagRes.skipped} 个` : ''}`);
      }
    }

    if (state.options.autoSaveDraft) {
      const draftBtn = findDraftButton();
      if (draftBtn) {
        draftBtn.click();
        appendLog('✓ 已自动点击“存为草稿”。');
      }
    }

    updateProgress(100, '全部完成！请预览检查后亲自点击发布。');
  }

  // ==================== 长文章模式执行流 (/new/long/) ====================

  function findLongImageDialogIframe() {
    return (
      document.getElementById('edui40_iframe') ||
      document.querySelector('iframe[src*="loftimage.html"]') ||
      null
    );
  }

  function closeLongImageDialog() {
    const closeBtn =
      document.getElementById('edui41_body') ||
      document.querySelector('.edui-dialog-closebutton .edui-button-body') ||
      document.querySelector('.edui-dialog-closebutton');
    if (closeBtn && isElementVisible(closeBtn)) {
      closeBtn.click();
    }
  }

  function isRealUploadedImageUrl(src) {
    if (!Parser.isSafeHttpUrl(src)) return false;
    // 排除 UEditor 本地占位图或加载动画图标
    if (/(?:loading|spacer|blank)\.(?:gif|png)$/i.test(src)) return false;
    return true;
  }

  async function uploadSingleImageInLongMode(file) {
    const before = await callBridge('GET_UEDITOR_STATE');
    const prevCounts = new Map();
    for (const s of before.srcs || []) {
      prevCounts.set(s, (prevCounts.get(s) || 0) + 1);
    }

    const toolbarBtn =
      document.getElementById('edui44_body') ||
      document.querySelector('.edui-for-insertimage .edui-button-body');
    if (!toolbarBtn) throw new Error('未找到长文章插入图片按钮');

    const { dataUrl, mime } = await fileToBitmapDataUrl(file);
    toolbarBtn.click();

    try {
      let uploadBtn = null;
      for (let i = 0; i < 30; i += 1) {
        if (state.cancelRequested) throw new Error('已手动中止任务');
        const dlgIframe = findLongImageDialogIframe();
        uploadBtn = dlgIframe && dlgIframe.contentDocument && dlgIframe.contentDocument.getElementById('imguploadbtn');
        if (uploadBtn) break;
        await sleep(150);
      }
      if (!uploadBtn) {
        throw new Error('长文章传图弹窗按钮未成功加载');
      }

      await callBridge('PATCH_LONG_IMAGE_IFRAME');
      const armRes = await callBridge('ARM_FILE_UPLOAD', {
        name: file.name,
        type: mime,
        dataUrl,
      });
      if (!armRes.ok) throw new Error(armRes.error || '启用长文章图片注入失败');

      uploadBtn.click();

      for (let t = 0; t < 100; t += 1) {
        if (state.cancelRequested) throw new Error('已手动中止任务');
        await sleep(300);
        const cur = await callBridge('GET_UEDITOR_STATE');
        const seen = new Map();
        for (const s of cur.srcs || []) {
          const nextCnt = (seen.get(s) || 0) + 1;
          seen.set(s, nextCnt);
          if (nextCnt > (prevCounts.get(s) || 0) && isRealUploadedImageUrl(s)) {
            return { url: s.split('?')[0] };
          }
        }
      }
      throw new Error('等待长文章图片上传超时');
    } finally {
      await callBridge('DISARM_FILE_UPLOAD').catch(() => {});
      closeLongImageDialog();
    }
  }

  async function runLongModeFill() {
    const curState = await callBridge('GET_UEDITOR_STATE');
    if ((curState.ok && (curState.textLen > 0 || (curState.srcs || []).length > 0)) || /\/edit\//i.test(location.pathname)) {
      const ok = window.confirm('检测到当前长文章编辑区已有内容，继续操作将覆盖原有正文，确定继续吗？');
      if (!ok) {
        appendLog('已取消操作，未改动原有内容。');
        return;
      }
    }

    const effectiveTitle = (state.titleEdited ? state.titleOverride : state.parsed.title || '').trim();
    const titleEl = document.getElementById('title');
    if (titleEl) {
      const clipped = Parser.truncateCodePoints(effectiveTitle, 32);
      setNativeInputValue(titleEl, clipped);
      if (clipped) {
        const over = Array.from(effectiveTitle).length > 32;
        appendLog(`✓ 已填长文章标题：${clipped}${over ? '（长文章限32字已截断）' : ''}`);
      }
    }

    const effectiveLead = (state.leadEdited ? state.leadOverride : state.parsed.leadCandidate || '').trim();
    const preEl = document.getElementById('pre');
    if (preEl && effectiveLead) {
      const clippedLead = Parser.truncateCodePoints(effectiveLead, 100);
      setNativeInputValue(preEl, clippedLead);
      appendLog(`✓ 已填入导语（${Array.from(clippedLead).length} 字）`);
    }

    const uploadedMap = {};
    if (state.options.includeImages && state.parsed.images.length > 0) {
      const queue = state.parsed.images
        .map((img) => ({ img, file: state.imageMatch.matched.get(img.index) }))
        .filter((x) => Boolean(x.file));

      for (let idx = 0; idx < queue.length; idx += 1) {
        if (state.cancelRequested) throw new Error('已手动中止任务');
        const { img, file } = queue[idx];
        updateProgress((idx / queue.length) * 85, `上传长文章配图 ${idx + 1}/${queue.length}：${file.name}`);
        appendLog(`[${idx + 1}/${queue.length}] 上传 ${file.name}…`);

        let uploaded = null;
        let lastErr = null;
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          if (state.cancelRequested) throw new Error('已手动中止任务');
          try {
            uploaded = await uploadSingleImageInLongMode(file);
            break;
          } catch (err) {
            lastErr = err;
            if (state.cancelRequested) throw new Error('已手动中止任务');
            if (attempt < 2) {
              appendLog(`  ↻ 第 ${attempt} 次上传失败，重试中… (${err.message})`);
              await sleep(900);
            }
          }
        }
        if (!uploaded) {
          throw new Error(`图片 ${file.name} 上传失败：${lastErr ? lastErr.message : '未知错误'}`);
        }
        uploadedMap[img.index] = uploaded;
        appendLog('  ✓ 上传成功');
        await sleep(500);
      }
    }

    updateProgress(92, '正在按段落顺序写入长文章正文…');
    const finalHtml = Parser.renderLofterHtml(state.parsed, {
      mode: 'long',
      includeImages: state.options.includeImages,
      includeCaptions: state.options.includeCaptions,
      boldHeadings: state.options.boldHeadings,
      blankLineBetweenParas: state.options.blankLineBetweenParas,
      prependDisclaimer: state.options.prependDisclaimer,
      disclaimerText: state.disclaimerText,
      uploadedMap,
    });
    const setRes = await callBridge('SET_UEDITOR_CONTENT', { html: finalHtml });
    if (!setRes.ok) throw new Error(setRes.error || '写入长文章正文失败');

    appendLog('✓ 长文章正文已就绪！请预览并手动点击右上角「发布」弹窗设置标签与发出。');
    updateProgress(100, '全部完成！请预览检查后亲自发布。');
  }

  // ==================== 拖拽递归读取目录 ====================

  function readEntriesAsync(reader) {
    return new Promise((resolve) => {
      const all = [];
      function step() {
        reader.readEntries(
          (batch) => {
            if (!batch || batch.length === 0) resolve(all);
            else {
              all.push(...batch);
              step();
            }
          },
          () => resolve(all)
        );
      }
      step();
    });
  }

  async function collectDroppedFiles(dataTransfer) {
    const items = Array.from(dataTransfer.items || []);
    if (items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
      const files = [];
      async function walkEntry(entry, prefix) {
        if (!entry) return;
        if (entry.isFile) {
          const f = await new Promise((resolve) => entry.file(resolve, () => resolve(null)));
          if (f) {
            if (prefix && !f.webkitRelativePath) {
              try {
                Object.defineProperty(f, 'webkitRelativePath', { value: `${prefix}${f.name}` });
              } catch (_) {
                // 忽略只读属性
              }
            }
            files.push(f);
          }
        } else if (entry.isDirectory) {
          const entries = await readEntriesAsync(entry.createReader());
          for (const child of entries) {
            await walkEntry(child, `${prefix}${entry.name}/`);
          }
        }
      }
      for (const item of items) {
        const entry = item.webkitGetAsEntry();
        if (entry) await walkEntry(entry, '');
      }
      return files;
    }
    return Array.from(dataTransfer.files || []);
  }

  // ==================== 界面渲染与交互 ====================

  let els = {};

  function appendLog(msg) {
    const time = new Date().toTimeString().slice(0, 8);
    state.logs.push(`[${time}] ${msg}`);
    if (state.logs.length > 80) state.logs.shift();
    if (els.logBox) {
      els.logBox.textContent = state.logs.join('\n');
      els.logBox.scrollTop = els.logBox.scrollHeight;
    }
  }

  function updateProgress(pct, label) {
    if (els.progressWrap) els.progressWrap.style.display = 'flex';
    if (els.progressFill) els.progressFill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
    if (els.progressText && label) els.progressText.textContent = label;
  }

  function setBusyControlsDisabled(disabled) {
    if (!els.pickMdBtn) return;
    els.pickMdBtn.disabled = disabled;
    els.pickImgDirBtn.disabled = disabled;
    els.pickWholeDirBtn.disabled = disabled;
    els.clearImgsBtn.disabled = disabled;
    els.mdPickerSelect.disabled = disabled;
    els.tagsOnlyBtn.disabled = disabled || detectEditorMode() === 'long';
  }

  function updateTitleCountHint() {
    if (!els.titleCount) return;
    const mode = detectEditorMode();
    const limit = mode === 'long' ? 32 : 50;
    const len = Array.from(els.titleInput.value || '').length;
    els.titleCount.textContent = `${len}/${limit}`;
    els.titleCount.style.color = len > limit ? '#dc2626' : '#64748b';
  }

  function updateTagCountHint() {
    if (!els.tagCount) return;
    const cnt = parseTagsList(els.tagsTextarea.value).length;
    els.tagCount.textContent = `${cnt}/10 个`;
    els.tagCount.style.color = cnt > 10 ? '#b45309' : '#64748b';
  }

  function refreshModeBadge() {
    if (!els.modeBadge) return;
    const mode = detectEditorMode();
    const isLong = mode === 'long';

    if (mode === 'text') {
      els.modeBadge.textContent = '就绪 · 文字模式';
      els.modeBadge.className = 'lsl-badge';
    } else if (isLong) {
      els.modeBadge.textContent = '就绪 · 长文章';
      els.modeBadge.className = 'lsl-badge';
    } else {
      els.modeBadge.textContent = '待点「文字」';
      els.modeBadge.className = 'lsl-badge lsl-badge-warn';
    }

    // 按当前模式动态适配可用功能区，避免误导
    if (els.leadInputWrap) els.leadInputWrap.style.display = isLong && state.parsed ? 'block' : 'none';
    if (els.optDraftRow) els.optDraftRow.style.display = isLong ? 'none' : 'flex';
    if (els.tagCard) els.tagCard.style.opacity = isLong ? '0.6' : '1';
    if (els.tagLongHint) els.tagLongHint.style.display = isLong ? 'block' : 'none';
    if (els.tagsOnlyBtn) els.tagsOnlyBtn.disabled = isLong || state.running || state.taggingBusy;
    if (els.calibrateBtn) els.calibrateBtn.style.display = isLong ? 'none' : 'inline';
    updateTitleCountHint();
  }

  function refreshMatchState() {
    if (!state.parsed) return;
    state.imageMatch = Parser.matchLocalImages(state.parsed.images, state.localFiles);

    els.statHan.textContent = state.parsed.stats.hanCount.toLocaleString();
    els.statPara.textContent = String(state.parsed.stats.paragraphCount);
    const totalImg = state.parsed.stats.imageCount;
    const matchedCnt = state.imageMatch.matched.size;
    els.statImg.textContent = `${matchedCnt}/${totalImg}`;

    const hasContent = state.parsed.blocks.length > 0;
    if (!hasContent) {
      els.imgStatusBox.className = 'lsl-warn-box';
      els.imgStatusBox.textContent = '⚠️ 该稿件正文为空，已禁用一键填入以防清空编辑区。';
      els.imgStatusBox.style.display = 'block';
    } else if (totalImg === 0) {
      els.imgStatusBox.className = 'lsl-ok-box';
      els.imgStatusBox.textContent = '纯文字稿件（不含图片引用），可直接一键填入。';
      els.imgStatusBox.style.display = 'block';
    } else if (state.imageMatch.missing.length === 0) {
      els.imgStatusBox.className = 'lsl-ok-box';
      els.imgStatusBox.textContent = `✓ 全部 ${totalImg} 张本地配图已匹配到位（当前图池共 ${state.localFiles.length} 张）。`;
      els.imgStatusBox.style.display = 'block';
    } else {
      els.imgStatusBox.className = 'lsl-missing-box';
      const missingNames = state.imageMatch.missing.map((m) => `• ${m.basename}`).join('\n');
      els.imgStatusBox.textContent = `已匹配 ${matchedCnt}/${totalImg} 张，还差 ${state.imageMatch.missing.length} 张图片（点“选图片文件夹”补充）：\n${missingNames}`;
      els.imgStatusBox.style.display = 'block';
    }

    els.fillBtn.disabled = state.running || !hasContent;
    els.checkBtn.disabled = !hasContent && !state.parsed.title;
  }

  async function selectMdByIndex(idx) {
    const file = state.mdFileList[idx];
    if (!file) return;
    if (file.size > MAX_TEXT_FILE_BYTES) {
      appendLog(`⚠️ 稿件 ${file.name} 超过 5MB，已跳过读取。`);
      return;
    }
    state.activeMdIndex = idx;
    const text = await file.text();
    state.mdFileName = file.name;
    state.parsed = Parser.parseMarkdown(text);
    state.titleOverride = state.parsed.title;
    state.titleEdited = false;
    state.leadOverride = state.parsed.leadCandidate;
    state.leadEdited = false;

    els.fileLabel.textContent = file.name;
    els.titleInput.value = state.titleOverride;
    els.leadInput.value = state.leadOverride;
    els.summaryArea.style.display = 'flex';
    els.riskBox.style.display = 'none';
    updateTitleCountHint();
    refreshModeBadge();
    appendLog(`已解析稿件「${file.name}」：${state.parsed.stats.hanCount} 汉字，${state.parsed.stats.imageCount} 张图。`);
    refreshMatchState();
  }

  async function ingestFiles(fileList, mode) {
    if (state.running) {
      appendLog('⚠️ 当前正在执行上传任务，请等待完成或中止后再导入新稿件。');
      return;
    }
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const mdFiles = files.filter((f) => /\.(md|markdown|txt)$/i.test(f.name));
    const imgFiles = files.filter((f) => /\.(jpg|jpeg|png|webp|gif)$/i.test(f.name));

    if (mdFiles.length === 0 && imgFiles.length === 0) {
      appendLog('⚠️ 未识别到支持的 .md/.txt 稿件或 jpg/png/webp/gif 图片。');
      return;
    }

    if (imgFiles.length > 0) {
      // 整目录导入或重新选择图片文件夹时直接替换图池，杜绝跨篇串用上一篇同名图
      if (mode === 'wholeDir' || mode === 'replaceImgs') {
        state.localFiles = imgFiles.slice();
        appendLog(`已载入 ${imgFiles.length} 张本地图片（已刷新图池，防跨篇串图）。`);
      } else {
        const map = new Map();
        for (const f of state.localFiles) map.set(f.webkitRelativePath || f.name, f);
        for (const f of imgFiles) map.set(f.webkitRelativePath || f.name, f);
        state.localFiles = Array.from(map.values());
        appendLog(`已追加 ${imgFiles.length} 张本地图片（当前图池共 ${state.localFiles.length} 张）。`);
      }
    }

    if (mdFiles.length > 0) {
      mdFiles.sort((a, b) => {
        const score = (n) => (/图文/.test(n) ? 0 : /\.md$/i.test(n) ? 1 : 2);
        return score(a.name) - score(b.name);
      });
      state.mdFileList = mdFiles;

      if (mdFiles.length > 1) {
        els.mdPickerWrap.style.display = 'block';
        els.mdPickerSelect.innerHTML = '';
        mdFiles.forEach((f, idx) => {
          const opt = document.createElement('option');
          opt.value = String(idx);
          opt.textContent = f.webkitRelativePath || f.name;
          els.mdPickerSelect.appendChild(opt);
        });
      } else {
        els.mdPickerWrap.style.display = 'none';
      }

      await selectMdByIndex(0);
    } else {
      refreshMatchState();
    }
  }

  function renderPresetChips() {
    els.presetChips.innerHTML = '';
    for (const preset of state.presets) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `lsl-chip${preset.id === state.activePresetId ? ' lsl-chip-active' : ''}`;
      chip.textContent = preset.name;
      chip.addEventListener('click', () => {
        state.activePresetId = preset.id;
        state.currentTagsText = preset.tags.join(', ');
        els.tagsTextarea.value = state.currentTagsText;
        updateTagCountHint();
        saveSettingsNow();
        renderPresetChips();
      });

      if (!preset.builtin) {
        const del = document.createElement('span');
        del.className = 'lsl-chip-del';
        del.textContent = '×';
        del.title = '删除自定义预设';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          state.presets = state.presets.filter((p) => p.id !== preset.id);
          if (state.activePresetId === preset.id && state.presets[0]) {
            state.activePresetId = state.presets[0].id;
            state.currentTagsText = state.presets[0].tags.join(', ');
            els.tagsTextarea.value = state.currentTagsText;
            updateTagCountHint();
          }
          saveSettingsNow();
          renderPresetChips();
        });
        chip.appendChild(del);
      }

      els.presetChips.appendChild(chip);
    }
  }

  function startCalibrateImageButton() {
    if (activeCalibrateCleanup) {
      activeCalibrateCleanup();
    }
    const hint = document.createElement('div');
    hint.className = 'lsl-pick-hint';
    hint.textContent = '请直接点击 LOFTER 编辑器工具栏里的「图片」图标（按 Esc 取消）';
    document.body.appendChild(hint);

    function cleanup() {
      hint.remove();
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      if (activeCalibrateCleanup === cleanup) {
        activeCalibrateCleanup = null;
      }
    }

    function onKey(e) {
      if (e.key === 'Escape') cleanup();
    }

    function onClick(e) {
      const target = e.target;
      if (target && target.closest('.lsl-drawer, .lsl-fab')) return;
      e.preventDefault();
      e.stopPropagation();

      let node = target;
      while (node && node.parentElement) {
        const parent = node.parentElement;
        if (parent.children.length >= 8 && parent.children.length <= 14 && parent.querySelectorAll('svg').length >= 8) {
          const idx = Array.from(parent.children).indexOf(node);
          if (idx >= 0) {
            state.calibratedImgBtnIndex = idx;
            saveSettingsNow();
            appendLog(`✓ 已校准传图按钮为工具栏第 ${idx + 1} 个图标（index=${idx}）。`);
            cleanup();
            return;
          }
        }
        node = parent;
      }
      appendLog('⚠️ 未能识别该点击位置为工具栏图标，请重试。');
      cleanup();
    }

    activeCalibrateCleanup = cleanup;
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
  }

  function mountUI() {
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'lsl-fab';
    fab.innerHTML = '<span class="lsl-fab-dot"></span><span>雷泉发文助手</span>';
    document.body.appendChild(fab);

    const drawer = document.createElement('aside');
    drawer.className = 'lsl-drawer lsl-hidden';
    drawer.innerHTML = `
      <div class="lsl-header">
        <div class="lsl-title-wrap">
          <h3 class="lsl-title">雷泉 LOFTER 助手</h3>
          <span class="lsl-badge" id="lslModeBadge">检测中</span>
        </div>
        <button type="button" class="lsl-close" id="lslCloseBtn" title="收起面板">×</button>
      </div>

      <div class="lsl-body">
        <!-- 1. 导入区域 -->
        <div class="lsl-card">
          <div class="lsl-card-title">
            <span>1. 导入 Markdown 与配图</span>
            <span id="lslFileLabel" style="font-weight:400;color:#6b7280;max-width:170px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">未选择稿件</span>
          </div>
          <div class="lsl-dropzone" id="lslDropzone">
            <p class="lsl-dropzone-tip">将 <b>.md</b> 稿件、图片或写作文件夹拖入此处</p>
            <div class="lsl-btn-row" style="justify-content:center;">
              <button type="button" class="lsl-btn lsl-btn-soft" id="lslPickMdBtn">选 .md 稿件</button>
              <button type="button" class="lsl-btn" id="lslPickImgDirBtn">选图片文件夹</button>
              <button type="button" class="lsl-btn" id="lslPickWholeDirBtn" title="同时包含 md 与图片子目录的文件夹（自动刷新图池）">整目录导入</button>
              <button type="button" class="lsl-btn" id="lslClearImgsBtn" title="清空已载入的本地图片缓存" style="padding:0 8px;">清空图池</button>
            </div>
            <input type="file" id="lslInputMd" accept=".md,.markdown,.txt" style="display:none" />
            <input type="file" id="lslInputImgDir" webkitdirectory multiple style="display:none" />
            <input type="file" id="lslInputWholeDir" webkitdirectory multiple style="display:none" />
          </div>

          <div id="lslMdPickerWrap" style="display:none;">
            <select class="lsl-select" id="lslMdPickerSelect"></select>
          </div>

          <div id="lslSummaryArea" style="display:none;flex-direction:column;gap:8px;">
            <div class="lsl-input-group">
              <input type="text" class="lsl-input" id="lslTitleInput" placeholder="文章标题（可留空发无标题）" />
              <span id="lslTitleCount" style="font-size:11px;color:#64748b;flex-shrink:0;">0/50</span>
              <button type="button" class="lsl-btn lsl-btn-warm" id="lslPrefixBtn" style="flex-shrink:0;padding:0 8px;" title="一键补全【レオ泉】前缀">+レオ泉</button>
            </div>
            <div id="lslLeadInputWrap" style="display:none;">
              <input type="text" class="lsl-input" id="lslLeadInput" placeholder="长文章导语（选填，最多100字）" maxlength="100" />
            </div>
            <div class="lsl-stats">
              <div class="lsl-stat-item"><div class="lsl-stat-val" id="lslStatHan">0</div><div class="lsl-stat-lbl">纯汉字</div></div>
              <div class="lsl-stat-item"><div class="lsl-stat-val" id="lslStatPara">0</div><div class="lsl-stat-lbl">自然段</div></div>
              <div class="lsl-stat-item"><div class="lsl-stat-val" id="lslStatImg">0/0</div><div class="lsl-stat-lbl">图片匹配</div></div>
            </div>
            <div id="lslImgStatusBox" style="display:none;white-space:pre-wrap;"></div>
          </div>
        </div>

        <!-- 2. 雷泉排版选项 & 发前自检 -->
        <div class="lsl-card">
          <div class="lsl-card-title">
            <span>2. 排版选项 & 发前自检</span>
            <button type="button" class="lsl-btn" id="lslCheckBtn" style="height:24px;padding:0 9px;font-size:11px;" disabled>违禁词自检</button>
          </div>
          <div class="lsl-check-list">
            <label class="lsl-check"><input type="checkbox" id="lslOptImages" /> 自动顺序上传并按段落插入全部配图</label>
            <label class="lsl-check"><input type="checkbox" id="lslOptCaptions" /> 保留图片下方斜体图注</label>
            <label class="lsl-check"><input type="checkbox" id="lslOptBoldH" /> 小标题自动加粗并空行分段</label>
            <label class="lsl-check"><input type="checkbox" id="lslOptBlankP" /> 正文段落间额外空一行（宽松阅读）</label>
            <label class="lsl-check"><input type="checkbox" id="lslOptDisclaimer" /> 若文首无排雷前言，自动补雷泉排雷声明</label>
            <label class="lsl-check" id="lslOptDraftRow"><input type="checkbox" id="lslOptDraft" /> 填入完成后自动点一次「存为草稿」</label>
          </div>
          <input type="text" class="lsl-input" id="lslDisclaimerInput" style="display:none;" placeholder="自定义雷泉排雷前言" />
          <input type="text" class="lsl-input" id="lslCustomRiskInput" placeholder="补充个人自定义自检词（逗号分隔，本地保存）" />
          <div id="lslRiskBox" style="display:none;white-space:pre-wrap;"></div>
        </div>

        <!-- 3. 雷泉常用 Tag 预设 -->
        <div class="lsl-card" id="lslTagCard">
          <div class="lsl-card-title">
            <span>3. 雷泉常用 Tag 预设 <span id="lslTagCount" style="font-weight:400;color:#64748b;"></span></span>
            <button type="button" class="lsl-btn" id="lslTagsOnlyBtn" style="height:24px;padding:0 9px;font-size:11px;">仅一键打 Tag</button>
          </div>
          <div id="lslTagLongHint" style="display:none;font-size:11px;color:#b45309;">提示：长文章页的标签需点击右上角「发布」后在发布确认弹窗中填写。</div>
          <div class="lsl-preset-chips" id="lslPresetChips"></div>
          <textarea class="lsl-textarea" id="lslTagsTextarea" placeholder="逗号分隔标签"></textarea>
          <div class="lsl-btn-row" style="justify-content:flex-end;">
            <button type="button" class="lsl-btn" id="lslSavePresetBtn" style="height:26px;font-size:11px;">存为新预设</button>
          </div>
        </div>

        <!-- 4. 执行日志 -->
        <div class="lsl-card">
          <div class="lsl-card-title"><span>执行日志</span></div>
          <div class="lsl-progress-wrap" id="lslProgressWrap" style="display:none;">
            <div style="font-size:11.5px;color:#1d4ed8;font-weight:600;" id="lslProgressText">准备中…</div>
            <div class="lsl-progress-bar"><div class="lsl-progress-fill" id="lslProgressFill"></div></div>
          </div>
          <div class="lsl-log" id="lslLogBox">已就绪：先选 .md 稿件与图片文件夹，再点下方“一键填入 LOFTER”。</div>
        </div>
      </div>

      <div class="lsl-footer">
        <div class="lsl-btn-row">
          <button type="button" class="lsl-btn lsl-btn-primary lsl-btn-lg" id="lslFillBtn" disabled>一键填入 LOFTER（不自动发布）</button>
          <button type="button" class="lsl-btn lsl-btn-danger" id="lslCancelBtn" style="display:none;height:38px;">中止</button>
        </div>
        <div class="lsl-footnote">
          <span>leosena-lofter · 纯本地运行</span>
          <button type="button" class="lsl-link-btn" id="lslCalibrateBtn">校准传图按钮</button>
        </div>
      </div>
    `;
    document.body.appendChild(drawer);

    els = {
      fab,
      drawer,
      modeBadge: drawer.querySelector('#lslModeBadge'),
      closeBtn: drawer.querySelector('#lslCloseBtn'),
      dropzone: drawer.querySelector('#lslDropzone'),
      fileLabel: drawer.querySelector('#lslFileLabel'),
      pickMdBtn: drawer.querySelector('#lslPickMdBtn'),
      pickImgDirBtn: drawer.querySelector('#lslPickImgDirBtn'),
      pickWholeDirBtn: drawer.querySelector('#lslPickWholeDirBtn'),
      clearImgsBtn: drawer.querySelector('#lslClearImgsBtn'),
      inputMd: drawer.querySelector('#lslInputMd'),
      inputImgDir: drawer.querySelector('#lslInputImgDir'),
      inputWholeDir: drawer.querySelector('#lslInputWholeDir'),
      mdPickerWrap: drawer.querySelector('#lslMdPickerWrap'),
      mdPickerSelect: drawer.querySelector('#lslMdPickerSelect'),
      summaryArea: drawer.querySelector('#lslSummaryArea'),
      titleInput: drawer.querySelector('#lslTitleInput'),
      titleCount: drawer.querySelector('#lslTitleCount'),
      prefixBtn: drawer.querySelector('#lslPrefixBtn'),
      leadInputWrap: drawer.querySelector('#lslLeadInputWrap'),
      leadInput: drawer.querySelector('#lslLeadInput'),
      statHan: drawer.querySelector('#lslStatHan'),
      statPara: drawer.querySelector('#lslStatPara'),
      statImg: drawer.querySelector('#lslStatImg'),
      imgStatusBox: drawer.querySelector('#lslImgStatusBox'),
      checkBtn: drawer.querySelector('#lslCheckBtn'),
      riskBox: drawer.querySelector('#lslRiskBox'),
      optImages: drawer.querySelector('#lslOptImages'),
      optCaptions: drawer.querySelector('#lslOptCaptions'),
      optBoldH: drawer.querySelector('#lslOptBoldH'),
      optBlankP: drawer.querySelector('#lslOptBlankP'),
      optDisclaimer: drawer.querySelector('#lslOptDisclaimer'),
      optDraftRow: drawer.querySelector('#lslOptDraftRow'),
      optDraft: drawer.querySelector('#lslOptDraft'),
      disclaimerInput: drawer.querySelector('#lslDisclaimerInput'),
      customRiskInput: drawer.querySelector('#lslCustomRiskInput'),
      tagCard: drawer.querySelector('#lslTagCard'),
      tagCount: drawer.querySelector('#lslTagCount'),
      tagLongHint: drawer.querySelector('#lslTagLongHint'),
      presetChips: drawer.querySelector('#lslPresetChips'),
      tagsTextarea: drawer.querySelector('#lslTagsTextarea'),
      tagsOnlyBtn: drawer.querySelector('#lslTagsOnlyBtn'),
      savePresetBtn: drawer.querySelector('#lslSavePresetBtn'),
      progressWrap: drawer.querySelector('#lslProgressWrap'),
      progressText: drawer.querySelector('#lslProgressText'),
      progressFill: drawer.querySelector('#lslProgressFill'),
      logBox: drawer.querySelector('#lslLogBox'),
      fillBtn: drawer.querySelector('#lslFillBtn'),
      cancelBtn: drawer.querySelector('#lslCancelBtn'),
      calibrateBtn: drawer.querySelector('#lslCalibrateBtn'),
    };

    els.optImages.checked = state.options.includeImages;
    els.optCaptions.checked = state.options.includeCaptions;
    els.optBoldH.checked = state.options.boldHeadings;
    els.optBlankP.checked = state.options.blankLineBetweenParas;
    els.optDisclaimer.checked = state.options.prependDisclaimer;
    els.optDraft.checked = state.options.autoSaveDraft;
    els.disclaimerInput.value = state.disclaimerText;
    els.disclaimerInput.style.display = state.options.prependDisclaimer ? 'block' : 'none';
    els.customRiskInput.value = state.customRiskWordsText;
    els.tagsTextarea.value = state.currentTagsText;
    renderPresetChips();
    updateTagCountHint();
    refreshModeBadge();

    fab.addEventListener('click', () => {
      state.open = !state.open;
      drawer.classList.toggle('lsl-hidden', !state.open);
      if (state.open) refreshModeBadge();
    });
    els.closeBtn.addEventListener('click', () => {
      state.open = false;
      drawer.classList.add('lsl-hidden');
    });

    els.pickMdBtn.addEventListener('click', () => els.inputMd.click());
    els.pickImgDirBtn.addEventListener('click', () => els.inputImgDir.click());
    els.pickWholeDirBtn.addEventListener('click', () => els.inputWholeDir.click());
    els.clearImgsBtn.addEventListener('click', () => {
      state.localFiles = [];
      appendLog('✓ 已清空本地图片缓存池。');
      refreshMatchState();
    });

    // 每次选完后立即清空 input.value，确保修改后重选同名文件/同目录依然触发 change
    els.inputMd.addEventListener('change', (e) => {
      const files = e.target.files;
      ingestFiles(files, 'md');
      e.target.value = '';
    });
    els.inputImgDir.addEventListener('change', (e) => {
      const files = e.target.files;
      ingestFiles(files, 'replaceImgs');
      e.target.value = '';
    });
    els.inputWholeDir.addEventListener('change', (e) => {
      const files = e.target.files;
      ingestFiles(files, 'wholeDir');
      e.target.value = '';
    });
    els.mdPickerSelect.addEventListener('change', (e) => selectMdByIndex(Number(e.target.value)));

    els.dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      els.dropzone.classList.add('lsl-dragover');
    });
    els.dropzone.addEventListener('dragleave', () => els.dropzone.classList.remove('lsl-dragover'));
    els.dropzone.addEventListener('drop', async (e) => {
      e.preventDefault();
      els.dropzone.classList.remove('lsl-dragover');
      if (state.running) {
        appendLog('⚠️ 当前正在执行上传任务，暂不接受新拖入文件。');
        return;
      }
      const dropped = await collectDroppedFiles(e.dataTransfer);
      const hasMdAndImgs =
        dropped.some((f) => /\.(md|markdown|txt)$/i.test(f.name)) &&
        dropped.some((f) => /\.(jpg|jpeg|png|webp|gif)$/i.test(f.name));
      await ingestFiles(dropped, hasMdAndImgs ? 'wholeDir' : 'append');
    });

    els.titleInput.addEventListener('input', () => {
      state.titleOverride = els.titleInput.value;
      state.titleEdited = true;
      updateTitleCountHint();
    });
    els.leadInput.addEventListener('input', () => {
      state.leadOverride = els.leadInput.value;
      state.leadEdited = true;
    });
    els.prefixBtn.addEventListener('click', () => {
      const next = Parser.ensureLeosenaTitlePrefix(els.titleInput.value);
      els.titleInput.value = next;
      state.titleOverride = next;
      state.titleEdited = true;
      updateTitleCountHint();
    });

    const bindOpt = (el, key, extra) => {
      el.addEventListener('change', () => {
        state.options[key] = el.checked;
        if (extra) extra(el.checked);
        saveSettingsNow();
      });
    };
    bindOpt(els.optImages, 'includeImages');
    bindOpt(els.optCaptions, 'includeCaptions');
    bindOpt(els.optBoldH, 'boldHeadings');
    bindOpt(els.optBlankP, 'blankLineBetweenParas');
    bindOpt(els.optDisclaimer, 'prependDisclaimer', (checked) => {
      els.disclaimerInput.style.display = checked ? 'block' : 'none';
    });
    bindOpt(els.optDraft, 'autoSaveDraft');

    els.disclaimerInput.addEventListener('input', () => {
      state.disclaimerText = els.disclaimerInput.value;
      saveSettingsDebounced();
    });
    els.customRiskInput.addEventListener('input', () => {
      state.customRiskWordsText = els.customRiskInput.value;
      saveSettingsDebounced();
    });
    els.tagsTextarea.addEventListener('input', () => {
      state.currentTagsText = els.tagsTextarea.value;
      updateTagCountHint();
      saveSettingsDebounced();
    });

    els.savePresetBtn.addEventListener('click', () => {
      const tags = parseTagsList(els.tagsTextarea.value);
      if (tags.length === 0) return;
      const name = window.prompt('给这套常用 Tag 预设起个名字：', `自定义 (${tags.length})`);
      if (!name || !name.trim()) return;
      const id = `custom_${Date.now()}`;
      state.presets.push({ id, name: name.trim(), builtin: false, tags });
      state.activePresetId = id;
      saveSettingsNow();
      renderPresetChips();
      appendLog(`✓ 已保存自定义预设「${name.trim()}」。`);
    });

    els.tagsOnlyBtn.addEventListener('click', async () => {
      if (state.running || state.taggingBusy) return;
      const tags = parseTagsList(els.tagsTextarea.value);
      if (tags.length === 0) {
        appendLog('⚠️ 当前标签列表为空。');
        return;
      }
      state.taggingBusy = true;
      els.tagsOnlyBtn.disabled = true;
      try {
        const res = await fillTagsInTextMode(tags);
        if (res.ok) {
          appendLog(`✓ 单独打 Tag 完成：新增 ${res.added} 个${res.skipped ? `，跳过已有 ${res.skipped} 个` : ''}。`);
        }
      } catch (err) {
        appendLog(`❌ 打 Tag 异常：${err.message}`);
      } finally {
        state.taggingBusy = false;
        refreshModeBadge();
      }
    });

    els.checkBtn.addEventListener('click', () => {
      if (!state.parsed) return;
      const customWords = parseTagsList(state.customRiskWordsText);
      const effectiveTitle = (state.titleEdited ? state.titleOverride : state.parsed.title || '').trim();
      const res = SensitiveCheck.scanDocument(
        { title: effectiveTitle, blocks: state.parsed.blocks },
        customWords
      );
      els.riskBox.style.display = 'block';
      if (res.totalHits === 0) {
        els.riskBox.className = 'lsl-ok-box';
        els.riskBox.textContent = '✓ 发前自检通过：标题、正文与图注均未命中高危词库与自定义屏蔽词。';
      } else {
        els.riskBox.className = 'lsl-warn-box';
        const shown = res.findings.slice(0, 15);
        const lines = shown.map((f, idx) => `${idx + 1}. [${f.location}] 命中【${f.word}】：${f.snippet}`);
        const extra = res.totalHits > 15 ? `\n……其余 ${res.totalHits - 15} 处已折叠，建议先修正上述项后复检。` : '';
        els.riskBox.textContent = `⚠️ 共发现 ${res.totalHits} 处风险词：\n${lines.join('\n')}${extra}`;
      }
    });

    els.calibrateBtn.addEventListener('click', startCalibrateImageButton);

    els.cancelBtn.addEventListener('click', () => {
      state.cancelRequested = true;
      cancelActiveUploadWaiter('已手动中止任务');
      callBridge('DISARM_FILE_UPLOAD').catch(() => {});
      appendLog('已中止当前任务并解除本地传图拦截。');
    });

    els.fillBtn.addEventListener('click', async () => {
      if (!state.parsed || state.parsed.blocks.length === 0 || state.running || state.taggingBusy) return;
      state.running = true;
      state.cancelRequested = false;
      els.fillBtn.disabled = true;
      setBusyControlsDisabled(true);
      els.cancelBtn.style.display = 'inline-flex';
      updateProgress(5, '正在检查 LOFTER 发文窗口…');

      try {
        const mode = detectEditorMode();
        if (mode === 'long') {
          await runLongModeFill();
        } else {
          await runTextModeFill();
        }
      } catch (err) {
        appendLog(`❌ 执行中断：${err.message}`);
        updateProgress(0, `执行中断：${err.message}`);
      } finally {
        state.running = false;
        setBusyControlsDisabled(false);
        els.fillBtn.disabled = !state.parsed || state.parsed.blocks.length === 0;
        els.cancelBtn.style.display = 'none';
        refreshModeBadge();
      }
    });

    // 仅当抽屉处于展开状态时低频刷新模式徽章，收起状态零 DOM 查询开销
    setInterval(() => {
      if (state.open) refreshModeBadge();
    }, 1500);
  }

  loadSettings().then(() => {
    mountUI();
  });
})();
