/**
 * 雷泉 LOFTER 图文发文助手 - 编辑器跨域 iframe 协作脚本
 * 注入目标：https://lofter.lf127.net/lofter-admin/*
 * 安全机制：严格校验 postMessage 来源 origin 与 ev.source，仅与父窗口 https://www.lofter.com 通信。
 */
(function () {
  'use strict';

  if (window.__LEOSENA_LOFTER_FRAME_INSTALLED__) return;
  window.__LEOSENA_LOFTER_FRAME_INSTALLED__ = true;

  const PARENT_ORIGIN = 'https://www.lofter.com';

  function isSafeHttpUrl(url) {
    return /^https?:\/\/[^\s"'<>]+$/i.test(String(url || '').trim());
  }

  function postToParent(type, payload) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(
          {
            __LSL_FRAME_MSG__: true,
            type,
            payload,
          },
          PARENT_ORIGIN
        );
      }
    } catch (_) {
      // 忽略已销毁帧通信异常
    }
  }

  window.addEventListener('message', (ev) => {
    if (!ev) return;
    const data = ev.data;
    if (!data || typeof data !== 'object') return;

    // 1. 捕获来自父窗口（LOFTER 主站）的图片上传回调与进度
    if (
      (ev.origin === PARENT_ORIGIN && ev.source === window.parent) ||
      (ev.origin === window.location.origin && ev.source === window)
    ) {
      if (data.name === 'commandHandler' && data.command) {
        const cmd = data.command;
        if (cmd.type === 'image' && cmd.value) {
          postToParent('UPLOAD_STARTED', {
            count: Array.isArray(cmd.value) ? cmd.value.length : 1,
          });
        } else if (cmd.type === 'uploadCallback' && cmd.value) {
          const url = String(cmd.value.url || '');
          postToParent('UPLOAD_CALLBACK', {
            key: String(cmd.value.key || ''),
            url: isSafeHttpUrl(url) ? url : '',
            width: Number(cmd.value.width || 0),
            height: Number(cmd.value.height || 0),
          });
        } else if (cmd.type === 'uploadProgress' && cmd.value) {
          postToParent('UPLOAD_PROGRESS', {
            key: String(cmd.value.key || ''),
            progress: Number(cmd.value.progress || 0),
          });
        }
        return;
      }
    }

    // 2. 扩展内部控制指令：仅严格接受来自父页面 https://www.lofter.com 的消息
    if (ev.origin !== PARENT_ORIGIN || ev.source !== window.parent) {
      return;
    }

    if (data.__LSL_CMD__ === 'SYNC_AFTER_SET_CONTENT') {
      setTimeout(() => {
        try {
          const pm = document.querySelector('.ProseMirror');
          if (pm) {
            pm.focus();
            // 仅在文末为文本段落且非图片节点时尝试轻触事务，避免误删文末图片
            const lastEl = pm.lastElementChild;
            if (lastEl && lastEl.tagName === 'P' && !lastEl.querySelector('img')) {
              const beforeLen = (pm.textContent || '').length;
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(lastEl);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
              document.execCommand('insertText', false, ' ');
              if ((pm.textContent || '').length === beforeLen + 1) {
                document.execCommand('delete', false);
              }
            }
          }
          // 同步通知编辑器向父页面上报最新 getContent
          window.postMessage(
            {
              name: 'commandHandler',
              command: { type: 'getContent' },
            },
            window.location.origin
          );
          postToParent('SYNC_DONE', { ok: true });
        } catch (err) {
          postToParent('SYNC_DONE', { ok: false, error: String(err) });
        }
      }, 160);
      return;
    }

    if (data.__LSL_CMD__ === 'PING') {
      const pm = document.querySelector('.ProseMirror');
      const textLen = pm ? (pm.textContent || '').trim().length : 0;
      const imgCount = pm ? pm.querySelectorAll('img').length : 0;
      postToParent('PONG', {
        reqId: data.reqId || '',
        ready: Boolean(pm),
        textLen,
        imgCount,
      });
    }
  });
})();
