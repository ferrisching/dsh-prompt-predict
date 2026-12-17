    // ============ 模块级共享状态（composer dock 写、设置页读） ============
    // 设置页本身拿不到会话上下文，但「思考档位」必须按**会话实际模型**生成，
    // 否则用户选到的档位可能不被真实调用的模型支持（表现为「设置都对但永远没有建议」）。
    // 设置页与 dock 可能是两个独立模块实例：当前会话不能只存在模块变量里。
    // dock 写入 localStorage，设置页在读取状态/点「试一下」时取最新值。
    var LIVE_SESSION_KEY = "dsh-prompt-predict.liveSessionId";
    function readLiveSessionId() {
      try { return window.localStorage?.getItem(LIVE_SESSION_KEY) || null; } catch { return undefined; }
    }
    var liveSessionId = readLiveSessionId() || null;
    var pluginPageOpener = null;   // DSH Plugins 页导航（旧运行时没有）

    // 模块级 Tab 监听：不依赖 dock 组件 effect 是否在会话切换后及时重挂。
    // 当前可见建议的 controller 放在 window 上，多个客户端模块实例共用。
    function installGhostTabListener() {
      if (typeof window === "undefined" || window.__dshPromptPredictTabInstalled) return;
      window.__dshPromptPredictTabInstalled = true;
      window.addEventListener("keydown", function (event) {
        if (!event || event.isComposing) return;
        if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        var controller = window.__dshPromptPredictTabAccept;
        if (!controller || typeof controller.canAccept !== "function" || typeof controller.accept !== "function") return;
        if (!controller.canAccept(event)) return;
        // 只要处于采纳上下文，就不让 Tab 把焦点移走；插入失败时保留 ghost 供重试。
        controller.accept();
        event.preventDefault();
        if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
        else event.stopPropagation();
      }, true);
    }
    function currentLiveSessionId() {
      var stored = readLiveSessionId();
      // undefined = 存储不可用；此时保留本模块内存里的值，不清掉它。
      if (stored !== undefined && stored !== liveSessionId) liveSessionId = stored;
      return liveSessionId;
    }
    function setLiveSessionId(id) {
      var next = id || null;
      if (liveSessionId === next && readLiveSessionId() === next) return;
      liveSessionId = next;
      try {
        var store = window.localStorage;
        if (store) {
          if (next) store.setItem(LIVE_SESSION_KEY, next);
          else store.removeItem(LIVE_SESSION_KEY);
        }
      } catch { /* 隐私模式：本次模块内仍可用 */ }
      window.dispatchEvent(new CustomEvent("dsh-prompt-predict:session", { detail: { sessionId: next } }));
    }
    // 预测运行记录：最近若干次（条数可在设置里调，默认 10），新的在前。
    // 持久化在应用自身的 localStorage（desktop 即 Electron 渲染层，web 即页面存储；都只在本机、不上传）：
    // 刷新页面或重启 App 后仍能回看，排障才有意义。
    // 模块加载时就注册方向键监听：组件挂载晚于宿主自己的键盘处理，可能被更早的
    // 监听器 stopImmediatePropagation 拦掉；这里注册得早，收到后再转给 dock。
    try {
      var forwardDown = function (event) {
        if (!event) return;
        if (event.key !== "ArrowDown" && event.key !== "Down") return;
        if (event.code && event.code !== "ArrowDown" && event.code !== "Down") return;
        window.dispatchEvent(new CustomEvent("dsh-prompt-predict:down", { detail: { native: event, phase: event.type } }));
      };
      window.addEventListener("keydown", forwardDown, true);
      window.addEventListener("keyup", forwardDown, true);
    } catch { /* 非浏览器环境 */ }

    var HISTORY_KEY = "dsh-prompt-predict.history";
    function readStoredHistory() {
      try {
        var store = window.localStorage;
        if (!store) return [];
        var raw = store.getItem(HISTORY_KEY);
        var list = raw ? JSON.parse(raw) : [];
        return Array.isArray(list) ? list.filter(function (item) { return item && typeof item.at === "number"; }) : [];
      } catch { return []; }
    }
    function persistHistory() {
      try {
        var store = window.localStorage;
        if (store) store.setItem(HISTORY_KEY, JSON.stringify(runHistory.slice(0, 50)));
      } catch { /* 隐私模式 / 配额满：不存也不影响功能 */ }
    }
    function normalizeHistoryLimit(limit) {
      var n = Number(limit);
      if (n === 0) return 0;   // 0 = 关闭历史
      return Number.isFinite(n) && n > 0 ? Math.min(50, Math.floor(n)) : 10;
    }
    // 加载或保存条数时立即裁剪并落盘，而不是等下一次预测才生效。
    function trimHistoryToLimit(limit) {
      var max = normalizeHistoryLimit(limit);
      var list = readStoredHistory();
      var trimmed = list.slice(0, max);
      runHistory = trimmed;
      if (trimmed.length !== list.length) {
        persistHistory();
        window.dispatchEvent(new CustomEvent("dsh-prompt-predict:run", {
          detail: { latest: trimmed[0] || null, history: trimmed.slice() },
        }));
      }
      return trimmed;
    }
    function historyEntryKey(item) {
      if (item && item.id) return String(item.id);
      // 老版本记录没有 id：用内容兜底去重，兼容已有的 localStorage 数据。
      return [item && item.at, item && item.sessionId, item && item.provider, item && item.model,
        item && item.suggestion, item && item.error].join("|");
    }
    // 撤销清空时合并「清空后的新记录」与「清空前快照」，新记录不会被覆盖。
    function mergeHistoryLists(current, snapshot, limit) {
      var seen = new Set();
      var merged = [];
      [current, snapshot].forEach(function (list) {
        (Array.isArray(list) ? list : []).forEach(function (item) {
          if (!item) return;
          var key = historyEntryKey(item);
          if (seen.has(key)) return;
          seen.add(key);
          merged.push(item);
        });
      });
      merged.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
      return merged.slice(0, normalizeHistoryLimit(limit));
    }
    // 存储位置的说法要跟运行环境一致：desktop 是 Electron 渲染层，web 是页面 localStorage。
    // 措辞写死成任意一种，另一个平台就会显示错。
    function isElectronEnv() {
      try {
        var ua = typeof navigator !== "undefined" && navigator && navigator.userAgent ? String(navigator.userAgent) : "";
        return /electron/i.test(ua);
      } catch { return false; }
    }
    // 查 npm registry 的 latest 版本；设置页手动检查和 composer 自动提示共用。
    function fetchLatestVersion() {
      var controller = new AbortController();
      var timer = setTimeout(function () { controller.abort(); }, 10000);
      return fetch("https://registry.npmjs.org/dsh-prompt-predict/latest", { signal: controller.signal, cache: "no-store" })
        .then(function (r) { if (!r || !r.ok) throw new Error("http " + (r && r.status)); return r.json(); })
        .then(function (j) { return j && typeof j.version === "string" ? j.version : ""; })
        .finally(function () { clearTimeout(timer); });
    }
    // 自动更新检查的去重：localStorage 时间戳，跨模块实例 10 分钟内只查一次
    // （同屏多个 composer dock 各自挂载，否则会各发一次 registry 请求）。
    var UPDATE_CHECK_TS_KEY = "dsh-prompt-predict.lastUpdateCheck";
    var UPDATE_CHECK_INTERVAL = 10 * 60 * 1000;
    function readLastUpdateCheck() {
      try { return Number(window.localStorage?.getItem(UPDATE_CHECK_TS_KEY)) || 0; } catch { return 0; }
    }
    function markUpdateChecked() {
      try { window.localStorage?.setItem(UPDATE_CHECK_TS_KEY, String(Date.now())); } catch { /* 记不了也不影响功能 */ }
    }

    // 语义化版本比较：只管 0.2.7 / 0.2.10 这种数字段，足够插件自更新用。
    // 放在共享作用域：设置页手动检查和 composer 自动提示都要用。
    function versionNewer(latest, current) {
      var a = String(latest || "0").split("."), b = String(current || "0").split(".");
      for (var i = 0; i < 3; i += 1) {
        var x = Number(a[i]) || 0, y = Number(b[i]) || 0;
        if (x > y) return true;
        if (x < y) return false;
      }
      return false;
    }

    // 默认 profile 名：桌面 App 是 desktop，web 构建是 web（与官方 profile 命名一致；
    // 自定义 profile 的用户在命令里自行替换）。
    function currentProfileName() { return isElectronEnv() ? "desktop" : "web"; }
    function storagePlatformKey() {
      return isElectronEnv() ? "storage.electron" : "storage.web";
    }
    // 「暂停 10 分钟」：临时静默预测。只存本机，到期自动恢复，不需要 Host 参与。
    var PAUSE_KEY = "dsh-prompt-predict.pausedUntil";
    function readPausedUntil() {
      try {
        var raw = window.localStorage && window.localStorage.getItem(PAUSE_KEY);
        var until = Number(raw) || 0;
        return until > Date.now() ? until : 0;
      } catch { return -1; }   // -1 = 存储不可用，由调用方保留内存状态
    }
    var pausedUntil = Math.max(0, readPausedUntil());
    function isPaused() {
      // 另一个模块实例可能刚改过暂停状态；每次判断都以共享存储为准。
      var stored = readPausedUntil();
      if (stored >= 0 && stored !== pausedUntil) pausedUntil = stored;
      return pausedUntil > Date.now();
    }
    function setPause(ms) {
      pausedUntil = ms > 0 ? Date.now() + ms : 0;
      try {
        var store = window.localStorage;
        if (store) {
          if (pausedUntil) store.setItem(PAUSE_KEY, String(pausedUntil));
          else store.removeItem(PAUSE_KEY);
        }
      } catch { /* 隐私模式：不存也不影响本次会话 */ }
      window.dispatchEvent(new CustomEvent("dsh-prompt-predict:pause", { detail: { until: pausedUntil } }));
      return pausedUntil;
    }

    // 最近预测记录：刷新页面、重启 App 都还在（存在应用自身的 localStorage，本机、不上传）
    var runHistory = readStoredHistory();
    var historyLimit = 10;
    // 会话标题：Host 端拿不到（会话对象没有标题字段），所以从客户端的会话 store 里取。
    // 不同版本 store 的形状不一样（数组 / {sessions:[...]} / {byId:{...}}），都试一遍。
    function titleOfSession(value) {
      if (!value || typeof value !== "object") return "";
      var t = value.title || value.name
        || (value.record && value.record.title)
        || (value.meta && value.meta.title)
        || "";
      return typeof t === "string" ? t.trim() : "";
    }
    function titleFromList(state, id) {
      if (!state || !id) return "";
      var list = null;
      if (Array.isArray(state)) list = state;
      else if (Array.isArray(state.sessions)) list = state.sessions;
      else if (Array.isArray(state.list)) list = state.list;
      else if (state.byId && typeof state.byId === "object") list = Object.keys(state.byId).map(function (k) { return state.byId[k]; });
      if (!list) return "";
      for (var i = 0; i < list.length; i += 1) {
        var item = list[i];
        if (!item) continue;
        var sid = item.id || item.sessionId;
        if (sid !== id) continue;
        var title = titleOfSession(item);
        if (title) return title;
      }
      return "";
    }
    // 会话显示名：上述标题优先，拿不到就退回「会话 id 尾部」。
    function runSessionName(run) {
      if (!run) return null;
      if (run.session) return run.session;
      if (!run.sessionId) return null;
      // DSH 的会话 id 形如 session-<uuid>：去掉前缀再取尾部，才不会人人都显示成 "session-"
      var raw = String(run.sessionId).replace(/^session[-_]/i, "");
      if (!raw) return String(run.sessionId);
      return raw.length > 8 ? raw.slice(-8) : raw;
    }
    function recordRun(sessionId, result, error, title, extra) {
      var at = Date.now();
      var entry = {
        id: at.toString(36) + "-" + Math.random().toString(36).slice(2, 8),
        at: at,
        sessionId: sessionId || null,
        session: (result && result.session) || (title && String(title).trim()) || null,
        ms: result && typeof result.ms === "number" ? result.ms : null,
        provider: (result && result.provider) || null,
        model: (result && result.model) || null,
        effortDropped: Boolean(result && result.effortDropped),
        dedupRetry: Boolean(result && result.dedupRetry),
        truncated: Boolean(result && result.truncated),
        suggestion: (result && typeof result.suggestion === "string" && result.suggestion.trim()) || null,
        error: error ? redactErrorText(error) : null,
        partialChars: extra && typeof extra.partialChars === 'number' ? extra.partialChars : null,
        diagnostics: extra && extra.diagnostics && typeof extra.diagnostics === 'object' ? extra.diagnostics : null,
      };
      // 以已落盘的那份为准再插队：dock 与设置页可能是两个模块实例，
      // 各自内存里的 runHistory 会互相覆盖，丢记录的根源就在这里。
      var list = readStoredHistory();
      list.unshift(entry);
      runHistory = list.slice(0, Math.max(0, historyLimit));
      persistHistory();
      window.dispatchEvent(new CustomEvent("dsh-prompt-predict:run", { detail: { latest: entry, history: runHistory.slice() } }));
    }

    // 采纳后回写最近一条历史：多候选时记录用户实际选中的那条，并标记已采纳。
    function patchLastRun(sessionId, patch) {
      try {
        var list = readStoredHistory();
        var index = -1;
        for (var i = 0; i < list.length; i += 1) {
          if (list[i] && list[i].sessionId === sessionId) { index = i; break; }
        }
        if (index < 0) return;
        list[index] = Object.assign({}, list[index], patch || {});
        runHistory = list.slice(0, Math.max(0, historyLimit));
        persistHistory();
        window.dispatchEvent(new CustomEvent("dsh-prompt-predict:run", { detail: { latest: list[index], history: runHistory.slice() } }));
      } catch { /* 存储不可用就算了，不影响采纳 */ }
    }

    // 档位下拉到底按哪个模型取的：跟随会话模型时这点必须让用户看见，
    // 否则「设置里的档位」和「真实调用用的模型」对不上时完全无从察觉。
    function effortSourceHint(st, t) {
      var eff = (st && st.effective) || {};
      var pinned = eff.provider && eff.provider !== "auto" && eff.model && eff.model !== "auto";
      if (pinned) return tt(t, "settings.effortHint");
      var cur = (st && st.sessionModel && st.sessionModel.model ? st.sessionModel : (st && st.current)) || {};
      if (!cur.provider || !cur.model) return tt(t, "settings.effortNoSession");
      return tt(t, "settings.effortFromSession", { provider: cur.provider, model: cur.model });
    }

    // 历史里一行的明细：模型 / 耗时 / 各种降级与截断标记；失败显示原因
    function historyDetail(item, t) {
      if (!item) return "";
      if (item.error) {
        var failed = tt(t, "run.failedShort", { reason: String(item.error).slice(0, 80) });
        if (typeof item.partialChars === "number" && item.partialChars > 0) {
          failed += " · " + tt(t, item.partialChars === 1 ? "run.partialCharsOne" : "run.partialChars", { count: item.partialChars });
        }
        var diag = item.diagnostics;
        if (diag && typeof diag === "object") {
          var bits = [];
          if (diag.finishKind) bits.push("finish=" + diag.finishKind);
          if (diag.hasFinish === false) bits.push("no-finish");
          if (typeof diag.textChars === "number") bits.push("text=" + diag.textChars);
          if (typeof diag.reasoningChars === "number" && diag.reasoningChars > 0) bits.push("reasoning=" + diag.reasoningChars);
          var types = Object.keys(diag.chunks || {}).filter(function (type) { return type !== "finish"; });
          if (types.length) bits.push(types.map(function (type) { return type + "×" + diag.chunks[type]; }).join(", "));
          if (bits.length) failed += " · " + bits.join(" · ");
        }
        return failed;
      }
      var bits = [(item.provider || "?") + " / " + (item.model || "?")];
      if (typeof item.ms === "number") bits.push(item.ms + " " + tt(t, "run.ms"));
      if (item.effortDropped) bits.push(tt(t, "run.effortDropped"));
      if (item.dedupRetry) bits.push(tt(t, "run.dedupRetry"));
      if (item.truncated) bits.push(tt(t, "run.truncated"));
      return bits.join(" · ");
    }

    // 启动遮罩可能比建议更晚消失。跟随实际定位到的编辑器同步占位符，
    // 节点被替换或灰字收起时只还原自己改过的样式。
    function syncPlaceholders(ed, hidden) {
      var current = new Set();
      var scope = ed && ed.parentElement;
      for (var depth = 0; depth < 3 && scope && scope.querySelectorAll; depth += 1) {
        // 主题可能把占位符放在外层，但不能越过多个输入框的共同祖先。
        if (scope.querySelectorAll('[data-composer-input]').length > 1) break;
        var nodes = scope.querySelectorAll('[data-composer-placeholder], [data-dsh-synthetic-placeholder], [class*="placeholder"], [data-placeholder]');
        Array.prototype.forEach.call(nodes, function (node) {
          if (node === ed || ed.contains(node) || node.contains(ed)) return;
          current.add(node);
          // 同一个节点可在多层命中。重复写 style 还会触发下一次测量。
          if (node.style.visibility === "hidden") return;
          hidden.set(node, node.style.visibility);
          node.style.visibility = "hidden";
        });
        scope = scope.parentElement;
      }
      hidden.forEach(function (old, node) {
        if (current.has(node)) return;
        if (node.style.visibility === "hidden") node.style.visibility = old;
        hidden.delete(node);
      });
    }

    // 行内 ghost text 覆盖层：不写进 Lexical，只有 Tab/点击采纳时才 insertText。
    function GhostOverlay(props) {
      var suggestion = props.suggestion;
      var truncated = Boolean(props.truncated);
      var _th = useState(false), truncatedHover = _th[0], setTruncatedHover = _th[1];
      var sessionId = props.sessionId;
      var onAccept = props.onAccept;
      var onReroll = props.onReroll;
      var busy = Boolean(props.busy);
      var canPrev = Boolean(props.canPrev);
      var nextAction = props.nextAction || "regen";
      var switchEnabled = props.switchEnabled !== false;
      var notice = typeof props.notice === "string" ? props.notice : "";
      var t = props.t;
      var _p = useState(null), pos = _p[0], setPos = _p[1];
      var ghostRef = useRef(null);
      var _shift = useState({ x: 0, y: 0 }), shift = _shift[0], setShift = _shift[1];
      var _wp = useState(0), widthPx = _wp[0], setWidthPx = _wp[1];
      var minimalDisplay = props.minimalDisplay === true;
      var _dp = useState(false), desktopPointer = _dp[0], setDesktopPointer = _dp[1];
      var showControls = !minimalDisplay || !desktopPointer;

      var placeholders = useRef(new Map());
      useLayoutEffect(function () {
        syncPlaceholders(pos && pos.editor, placeholders.current);
      }, [pos]);
      useLayoutEffect(function () {
        var hidden = placeholders.current;
        return function () { syncPlaceholders(null, hidden); };
      }, []);

      // 混合设备即使以鼠标为主指针，也要为触屏保留可点按的按钮。
      useLayoutEffect(function () {
        if (!minimalDisplay || typeof window.matchMedia !== "function") return;
        var media = window.matchMedia("(hover: hover) and (pointer: fine) and (not (any-pointer: coarse))");
        var update = function () { setDesktopPointer(media.matches === true); };
        update();
        if (typeof media.addEventListener === "function") {
          media.addEventListener("change", update);
          return function () { media.removeEventListener("change", update); };
        }
        if (typeof media.addListener === "function") {
          media.addListener(update);
          return function () { media.removeListener(update); };
        }
      }, [minimalDisplay]);

      // 渲染后按「实际视口位置 vs 期望位置」自校正：无论祖先是否有 transform、
      // 嵌套了几个包含块，都能把 ghost 拉回编辑器坐标。
      useLayoutEffect(function () {
        var el = ghostRef.current;
        if (!el || !pos) return;
        var r;
        try { r = el.getBoundingClientRect(); } catch { return; }
        var dx = pos.left - r.left;
        var dy = pos.top - r.top;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
          setShift(function (prev) { return { x: prev.x + dx, y: prev.y + dy }; });
        }
        // 祖先缩放会把 CSS 宽度再放大/缩小一次；按实际/布局宽度比例反算。
        var layoutWidth = el.offsetWidth || el.clientWidth;
        if (pos.width > 0 && layoutWidth > 0 && r.width > 0) {
          var ratio = r.width / layoutWidth;
          if (ratio > 0.1 && ratio < 10 && Math.abs(r.width - pos.width) > 2) {
            setWidthPx(pos.width / ratio);
          }
        }
      }, [pos, suggestion]);
      var measure = useCallback(function () {
        // ghost 自己所在的 slot 若在隐藏/后台 pane，直接不渲染，避免它画到可见区域。
        if (ghostRef.current && isChainHidden(ghostRef.current)) { setPos(null); return; }
        // 从 ghost 自己所在的 slot 往上找最近的 composer，避免侧边栏场景量到主输入框。
        var ed = ghostRef.current ? findEditorNear(ghostRef.current, sessionId) : findEditor(sessionId);
        // 编辑器短暂不可见（焦点/滚动切换）时保留上一帧位置，避免 ghost 闪一下消失。
        if (!ed) return;
        var r = ed.getBoundingClientRect();
        var cs = getComputedStyle(ed);
        // 宽度也照抄输入框的**内容区**：建议长的时候在原位折行，而不是被 60ch 截断成省略号。
        var padLeft = parseFloat(cs.paddingLeft || "0") || 0;
        var padRight = parseFloat(cs.paddingRight || "0") || 0;
        // 已逐段采纳时 ghost 要接在前缀后面：优先用光标位置
        var caret = null;
        try {
          var sel = typeof window.getSelection === "function" ? window.getSelection() : null;
          if (sel && sel.rangeCount && ed.contains(sel.anchorNode)) {
            var range = sel.getRangeAt(0).cloneRange();
            var rects = typeof range.getClientRects === "function" ? range.getClientRects() : null;
            var rr = rects && rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
            if (rr && (rr.width > 0 || rr.height > 0)) caret = rr;
          }
        } catch { /* 选区不可用时退回编辑器起点 */ }
        var left = caret ? Math.max(caret.left, r.left + padLeft) : r.left + padLeft;
        var top = caret ? Math.max(caret.top, r.top + parseFloat(cs.paddingTop || "0")) : r.top + parseFloat(cs.paddingTop || "0");
        var width = r.width > 0 ? Math.max(80, (typeof r.right === "number" ? r.right : r.left + r.width) - padRight - left) : 0;
        var viewportWidth = Number(window.innerWidth) || 0;
        if (width && viewportWidth > 0) width = Math.min(width, Math.max(40, viewportWidth - left - 8));
        // 侧边栏/窄容器：不能只按 viewport 收敛，还要服从 composer 容器宽度。
        var scope = (ed.closest && ed.closest('[class*="composer"], [data-composer]')) || ed.parentElement;
        var scopeRect = scope && typeof scope.getBoundingClientRect === "function" ? scope.getBoundingClientRect() : null;
        if (width && scopeRect && scopeRect.width > 0) {
          width = Math.min(width, Math.max(40, scopeRect.width - padLeft - padRight - 4));
        }
        setPos({
          editor: ed,
          left: left,
          top: top,
          width: width,
          fontFamily: cs.fontFamily,
          fontSize: cs.fontSize,
          lineHeight: cs.lineHeight,
          fontWeight: cs.fontWeight,
        });
      }, [sessionId]);

      useEffect(function () {
        measure();
        var ed = findEditor(sessionId);
        var ro = null;
        if (typeof ResizeObserver !== "undefined" && ed) {
          ro = new ResizeObserver(measure);
          ro.observe(ed);
          var scope = findComposerScope(sessionId);
          if (scope && scope !== ed) ro.observe(scope);
        }
        window.addEventListener("resize", measure, true);
        window.addEventListener("scroll", measure, true);
        // 侧栏关闭会移动 composer 但未必改变尺寸：监听 body 的 DOM/属性变化并防抖重测。
        var pending = null;
        var schedule = function () {
          if (pending) return;
          pending = setTimeout(function () { pending = null; measure(); }, 50);
        };
        var mo = null;
        if (typeof MutationObserver !== "undefined" && document.body) {
          mo = new MutationObserver(schedule);
          mo.observe(document.body, {
            childList: true, subtree: true,
            attributes: true, attributeFilter: ["class", "style", "inert", "aria-hidden"],
          });
        }
        // 分割条/侧栏拖拽结束后再测一次最终布局；拖拽中间态不能作为最终位置。
        var docTarget = typeof document.addEventListener === "function" ? document : null;
        var onDragEnd = function () { schedule(); };
        if (docTarget) {
          docTarget.addEventListener("pointerup", onDragEnd, true);
          docTarget.addEventListener("pointercancel", onDragEnd, true);
          docTarget.addEventListener("transitionend", onDragEnd, true);
        }
        window.addEventListener("mouseup", onDragEnd, true);
        window.addEventListener("blur", onDragEnd, true);
        return function () {
          if (pending) clearTimeout(pending);
          if (mo) mo.disconnect();
          if (ro) ro.disconnect();
          if (docTarget) {
            docTarget.removeEventListener("pointerup", onDragEnd, true);
            docTarget.removeEventListener("pointercancel", onDragEnd, true);
            docTarget.removeEventListener("transitionend", onDragEnd, true);
          }
          window.removeEventListener("mouseup", onDragEnd, true);
          window.removeEventListener("blur", onDragEnd, true);
          window.removeEventListener("resize", measure, true);
          window.removeEventListener("scroll", measure, true);
        };
      }, [measure, suggestion]);

      // ghost 是浮层，不参与输入框排版：主题一旦把 [data-composer-input] 压成一行高
      // （例如 dsh-claude-style 的 min-height:24px + overflow:hidden），换行的建议和它后面的
      // 操作提示就会溢出到输入框外，盖住输入框下方的按钮。这里按 ghost 的真实高度把输入框的
      // min-height 临时撑起来，ghost 收起后还原；单行建议不改变高度，观感与原来一致。
      var growRef = useRef(null);
      useLayoutEffect(function () {
        var el = ghostRef.current;
        var ed = findEditor(sessionId);
        var resetHeight = function () {
          var grown = growRef.current;
          if (!grown || !grown.ed || !grown.ed.style) return;
          try { grown.ed.style.minHeight = grown.base; } catch { /* 样式不可写就算了 */ }
        };
        if (!el || !ed || !ed.style) { resetHeight(); return; }
        var height = 0;
        try { height = el.getBoundingClientRect().height; } catch { return; }
        var cs = null;
        try { cs = getComputedStyle(ed); } catch { cs = null; }
        if (!growRef.current || growRef.current.ed !== ed) {
          var previous = growRef.current;
          if (previous && previous.ed && previous.ed.style && previous.ed !== ed) {
            try { previous.ed.style.minHeight = previous.base; } catch { /* 忽略 */ }
          }
          var base = "";
          try {
            if (ed.getAttribute("data-prompt-predict-grow-base") === null) {
              base = ed.style.minHeight || "";
              ed.setAttribute("data-prompt-predict-grow-base", base);
            } else {
              base = ed.getAttribute("data-prompt-predict-grow-base") || "";
            }
          } catch { base = ""; }
          // natural 高度必须取自 CSS：inline min-height 可能正是上一帧自己写进去的。
          var natural = 0;
          try {
            var saved = ed.style.minHeight;
            ed.style.minHeight = base;
            natural = parseFloat(getComputedStyle(ed).minHeight || "0") || 0;
            ed.style.minHeight = saved;
          } catch { natural = 0; }
          growRef.current = { ed: ed, base: base, natural: natural };
        }
        var padTop = cs ? (parseFloat(cs.paddingTop || "0") || 0) : 0;
        var padBottom = cs ? (parseFloat(cs.paddingBottom || "0") || 0) : 0;
        var need = Math.ceil(padTop + height + padBottom);
        var next = need > growRef.current.natural + 1 ? need + "px" : growRef.current.base;
        if (ed.style.minHeight !== next) ed.style.minHeight = next;
      });
      // 卸载时还原，避免组件消失后输入框停在撑高的状态。
      useEffect(function () {
        return function () {
          var grown = growRef.current;
          if (grown && grown.ed && grown.ed.style) {
            try { grown.ed.style.minHeight = grown.base; } catch { /* 忽略 */ }
          }
          growRef.current = null;
        };
      }, []);

      if (!pos) return null;
      return h("div", {
        ref: ghostRef,
        role: "status",
        "aria-live": "polite",
        "data-prompt-predict-ghost": "true",
        dir: "auto",
        style: {
          position: "fixed", left: pos.left + shift.x, top: pos.top + shift.y, zIndex: 60, margin: 0, padding: 0, border: 0, background: "transparent", inset: "auto",
          width: widthPx || pos.width || undefined,
          pointerEvents: "none",
          fontFamily: pos.fontFamily, fontSize: pos.fontSize, lineHeight: pos.lineHeight, fontWeight: pos.fontWeight,
          // 长建议在原位折行显示，完整可见；只有采纳才写进 Lexical。
          color: token("label-tertiary", colors().ghostText), whiteSpace: "pre-wrap", overflowWrap: "anywhere", wordBreak: "break-word",
        },
      },
        h("span", {
          "data-prompt-predict-text": "true",
          style: { color: token("label-tertiary", colors().ghostText) },
        }, suggestion),
        busy || (!showControls && !notice && !truncated) ? null : h("span", {
          style: { display: "inline-flex", alignItems: "center", gap: 6, marginInlineStart: 8, whiteSpace: "nowrap", verticalAlign: "middle" },
        },
          showControls ? h("button", {
            type: "button", onClick: onAccept,
            title: tt(t, "ghost.acceptHint"), "aria-label": tt(t, "ghost.acceptHint"),
            style: {
              pointerEvents: "auto", padding: "0 9px", height: 24, borderRadius: 6,
              border: "1px solid " + token("border-l1", colors().border), background: token("bg-layer-2", colors().softBg),
              color: token("label-secondary", colors().chipText), fontSize: 11, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", cursor: "pointer",
            },
          }, "Tab") : null,
          showControls && canPrev
            ? h("span", {
              "data-prompt-predict-prev-hint": "true",
              title: tt(t, "ghost.prevHint"),
              style: { color: token("label-tertiary", colors().ghostHint), fontSize: 11, whiteSpace: "nowrap" },
            }, tt(t, "ghost.prevHint"))
            : null,
          showControls && (nextAction === "next" || nextAction === "regen")
            ? h("span", {
              "data-prompt-predict-replace-hint": "true",
              title: tt(t, nextAction === "next" ? "ghost.nextHint" : "ghost.regenHint"),
              style: { color: token("label-tertiary", colors().ghostHint), fontSize: 11, whiteSpace: "nowrap" },
            }, tt(t, nextAction === "next" ? "ghost.nextHint" : "ghost.regenHint"))
            : null,
          notice
            ? h("span", {
              "data-prompt-predict-notice": "true",
              style: { color: token("label-tertiary", colors().ghostHint), fontSize: 10, whiteSpace: "nowrap" },
            }, notice)
            : null,
          showControls && onReroll
            ? h("button", {
              type: "button", onClick: onReroll, title: tt(t, "ghost.reroll"), "aria-label": tt(t, "ghost.reroll"),
              style: {
                pointerEvents: "auto", width: 24, height: 24, padding: 0, borderRadius: 6,
                border: "1px solid var(--dsw-alias-border-l1, " + colors().border + ")", background: "var(--dsw-alias-bg-secondary, " + colors().softBg + ")",
                color: token("label-secondary", colors().chipText), fontSize: 12, lineHeight: 1, cursor: "pointer",
              },
            }, "↻")
            : null,
          showControls ? h("span", { style: { color: token("label-tertiary", colors().ghostHint), fontSize: 11, whiteSpace: "nowrap" } }, tt(t, "ghost.dismiss")) : null,
          truncated
            ? h("span", {
              // 覆盖层整体 pointer-events:none：这里单独放开，悬停时把设置路径直接展开在文字里
              //（原生 title 在这个渲染环境不弹，只变光标）
              "data-prompt-predict-truncated": "true", role: "note",
              "aria-label": tt(t, "ghost.truncatedHint"),
              style: { color: colors().ghostTruncated, fontSize: 11, whiteSpace: "nowrap", pointerEvents: "auto", cursor: "help" },
              onMouseEnter: function () { setTruncatedHover(true); },
              onMouseLeave: function () { setTruncatedHover(false); },
            }, truncatedHover ? tt(t, "ghost.truncatedHint") : tt(t, "ghost.truncated"))
            : null
        )
      );
    }

    // 原生 title 在这个渲染环境里不弹（只变光标），改成自绘 tooltip：鼠标移入/键盘聚焦都显示。
    function InfoHint(props) {
      var _o = useState(false), open = _o[0], setOpen = _o[1];
      var show = function () { setOpen(true); };
      var hide = function () { setOpen(false); };
      return h("span", {
        style: SS.hintAnchor,
        tabIndex: 0,
        "data-prompt-predict-hint-more": "true",
        onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide,
      },
        h("span", { style: SS.hintWithMore }, props.text),
        // 浮层气泡：绝对定位，不改变行高
        open ? h("span", { role: "tooltip", style: SS.hintDetail }, props.full) : null);
    }

    // 暂停剩余时间：m:ss
    function formatLeft(ms) {
      var total = Math.max(0, Math.ceil(ms / 1000));
      var m = Math.floor(total / 60);
      var sec = total % 60;
      return m + ":" + (sec < 10 ? "0" + sec : String(sec));
    }

    // 错误文本脱敏后再落盘/展示：provider 报错里可能带内部 URL、query key、Bearer token。
    function redactErrorText(text) {
      return String(text == null ? "" : text)
        .replace(/https?:\/\/\S+/gi, "[url]")
        .replace(/\b(api[_-]?key|token|key|signature|secret)=([^\s&]+)/gi, function (_all, k) { return k + "=[redacted]"; })
        .replace(/\b(Authorization:\s*Bearer|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
        .slice(0, 400);
    }

    // 连续失败计数放在模块级：同屏可能同时挂着多个 composer dock（子会话等），
    // 各算各的会导致「两个会话各失败一次」永远到不了提示阈值。
    // 但提示只在**最近失败的那个会话**里显示，避免一个会话超时、满屏 composer 都弹提示。
    var failState = { streak: 0, reason: "", sessionId: null };
    function noteFailure(sessionId, reason) {
      failState = { streak: failState.streak + 1, reason: redactErrorText(reason), sessionId: sessionId || null };
      try { window.dispatchEvent(new CustomEvent("dsh-prompt-predict:fail", { detail: failState })); } catch { /* 忽略 */ }
    }
    function noteSuccess() {
      if (!failState.streak) return;
      failState = { streak: 0, reason: "", sessionId: null };
      try { window.dispatchEvent(new CustomEvent("dsh-prompt-predict:fail", { detail: failState })); } catch { /* 忽略 */ }
    }

    // 连续失败时在输入框里给一行提示：以前失败是彻底静默的，用户只会觉得「插件没反应」。
    function ComposerHint(props) {
      var sessionId = props.sessionId;
      var text = props.text;
      var t = props.t;
      var _p = useState(null), pos = _p[0], setPos = _p[1];

      var measure = useCallback(function () {
        var ed = findEditor(sessionId);
        if (!ed) { setPos(null); return; }
        var r = ed.getBoundingClientRect();
        var cs = getComputedStyle(ed);
        var padLeft = parseFloat(cs.paddingLeft || "0") || 0;
        var padRight = parseFloat(cs.paddingRight || "0") || 0;
        var scope = findComposerScope(sessionId);
        var box = scope && typeof scope.getBoundingClientRect === "function" ? scope.getBoundingClientRect() : null;
        var off = fixedPositionOffset(ed);
        setPos({
          left: r.left + padLeft - off.x,
          top: r.top + parseFloat(cs.paddingTop || "0") - off.y,
          width: r.width > 0 ? Math.max(80, r.width - padLeft - padRight) : 0,
          height: r.height || 0,
          bottom: (box && box.height ? box.top + box.height : r.top + (r.height || 0)) - off.y,
          fontFamily: cs.fontFamily, fontSize: cs.fontSize,
        });
      }, [sessionId]);

      useEffect(function () {
        measure();
        window.addEventListener("resize", measure, true);
        window.addEventListener("scroll", measure, true);
        return function () {
          window.removeEventListener("resize", measure, true);
          window.removeEventListener("scroll", measure, true);
        };
      }, [measure, text]);

      if (!pos) return null;
      return h("div", {
        role: "status",
        "aria-live": "polite",
        "data-prompt-predict-hint": "true",
        dir: "auto",
        style: {
          position: "fixed", left: pos.left, top: props.below ? pos.bottom + 4 : pos.top, zIndex: 60,
          width: pos.width || undefined, pointerEvents: "none",
          fontFamily: pos.fontFamily, fontSize: pos.fontSize,
          color: colors().warn, whiteSpace: "pre-wrap", overflowWrap: "anywhere",
        },
      },
        h("span", null, text),
        props.actionLabel
          ? h("button", {
            type: "button", "data-prompt-predict-hint-action": "true",
            onClick: props.onAction,
            style: {
              pointerEvents: "auto", marginInlineStart: 8, background: "none", border: 0,
              color: token("state-business-primary", colors().link), fontSize: 11.5,
              textDecoration: "underline", cursor: "pointer", fontFamily: "inherit",
            },
          }, props.actionLabel)
          : null);
    }

