/* 卫戍协议 · 战术台 — UI 控制器 */
(function () {
  "use strict";
  const DATA = window.SP_DATA;
  const E = window.SPEngine;
  const $ = sel => document.querySelector(sel);
  const OP = new Map(DATA.operators.map(o => [o.name, o]));
  const BOND = new Map(DATA.bonds.map(b => [b.name, b]));
  const STRAT = new Map(DATA.strategies.map(s => [s.name, s]));
  const SAVE_KEY = "sp_tactics_run_v1";
  const DRAFT_KEY = "sp_tactics_draft_v1";
  const TIER_VAR = { 1: "var(--t1)", 2: "var(--t2)", 3: "var(--t3)", 4: "var(--t4)", 5: "var(--t5)", 6: "var(--t6)" };

  let run = null;
  let draft = null;
  let savedRun = null;
  let undoStack = [];
  let recentOps = [];
  let pipWindow = null;
  let confirmCb = null;
  let pickerState = null;
  let liveBans = null;
  let opBanDraft = null;
  let manualKind = "spend";
  let openBonds = new Set();
  let bondFilter = "all";
  let quickCursor = -1;
  let quickMatches = [];
  let focusQuickAfterRender = false;
  const OCR_ORIGIN = (location.protocol === "http:" || location.protocol === "https:") ? "" : "http://127.0.0.1:8765";
  const OCR_AUTO_KEY = "sp_ocr_auto";
  let ocr = {
    available: false, auto: (() => { try { return localStorage.getItem(OCR_AUTO_KEY) !== "0"; } catch (e) { return true; } })(),
    status: null, seq: 0, busy: false, poll: null, lastError: "",
  };

  // ---------------- utils ----------------
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const pct = v => Math.round((v || 0) * 100);
  const fmt = n => (n == null ? "-" : String(n));
  const uniq = arr => Array.from(new Set(arr));
  const tierColor = t => TIER_VAR[t] || "var(--muted)";
  const bondStyle = name => { const b = BOND.get(name); return `--c:${b ? b.color : "#7f8c8d"}`; };
  const opOf = u => OP.get(u && u.opId);
  const nowRound = () => run ? run.round : 1;

  function loadJSON(key, fallback) {
    try { const s = localStorage.getItem(key); return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; }
  }
  function saveJSON(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); return true; } catch (e) { return false; }
  }
  function saveRun() { if (run) saveJSON(SAVE_KEY, run); }
  function saveDraft() { if (draft) saveJSON(DRAFT_KEY, draft); }
  function normalizeRun(r) {
    if (!r) return r;
    r.bans = r.bans || { core: [], extra: [], ops: [] };
    r.bans.core = r.bans.core || []; r.bans.extra = r.bans.extra || []; r.bans.ops = r.bans.ops || [];
    r.targets = r.targets || { core: [], extra: [] };
    r.targets.core = r.targets.core || []; r.targets.extra = r.targets.extra || [];
    r.layers = r.layers || {};
    r.shop = r.shop || []; r.bench = r.bench || []; r.board = r.board || [];
    r.commandUses = r.commandUses || {}; r.commandRoundUses = r.commandRoundUses || {}; r.commandCooldowns = r.commandCooldowns || {};
    r.eventDone = r.eventDone || {};
    r.log = r.log || [];
    r.pendingReward = r.pendingReward || null;
    return r;
  }

  function defaultDraft() {
    return {
      step: 1, modeId: DATA.economy.defaultMode, bans: { core: [], extra: [], ops: [] },
      strategyId: "", playstyle: "balanced", targets: { core: [], extra: [] },
      round: 1, level: 1, hp: 28, gold: DATA.economy.income[1] || 4,
      checklist: {}, notes: "",
    };
  }
  function sanitizeDraft(d) {
    const base = defaultDraft();
    d = Object.assign(base, d || {});
    d.bans = Object.assign({ core: [], extra: [], ops: [] }, d.bans || {});
    d.targets = Object.assign({ core: [], extra: [] }, d.targets || {});
    d.bans.core = (d.bans.core || []).filter(n => BOND.has(n) && BOND.get(n).kind === "core");
    d.bans.extra = (d.bans.extra || []).filter(n => BOND.has(n) && BOND.get(n).kind === "extra" && BOND.get(n).bannable);
    d.bans.ops = (d.bans.ops || []).filter(n => OP.has(n));
    const m = DATA.economy.modes[d.modeId] || DATA.economy.modes[DATA.economy.defaultMode];
    const ex = new Set(m.excludeBonds || []);
    d.bans.core = d.bans.core.filter(n => !ex.has(n)).slice(0, m.banCore);
    d.bans.extra = d.bans.extra.filter(n => !ex.has(n)).slice(0, m.banExtra);
    d.round = clamp(+d.round || 1, 1, 15);
    d.level = clamp(+d.level || 1, 1, DATA.economy.maxLevel || 6);
    d.hp = clamp(+d.hp || m.hp || 28, 1, 99);
    d.gold = clamp(+d.gold || 0, 0, 99);
    d.step = clamp(+d.step || 1, 1, 3);
    return d;
  }

  function tempRun(overrides) {
    const d = draft;
    return E.createRun(Object.assign({
      modeId: d.modeId, strategyId: d.strategyId, playstyle: d.playstyle,
      bans: { core: d.bans.core.slice(), extra: d.bans.extra.slice(), ops: d.bans.ops.slice() },
      targets: { core: d.targets.core.slice(), extra: d.targets.extra.slice() },
      round: d.round, level: d.level, hp: d.hp, gold: d.gold,
    }, overrides || {}));
  }

  // ---------------- toast / modal ----------------
  function toast(msg, type, ms) {
    const root = $("#toastRoot");
    const n = document.createElement("div");
    n.className = "toast " + (type || "ok");
    n.textContent = msg;
    root.appendChild(n);
    setTimeout(() => { n.style.opacity = "0"; n.style.transform = "translateY(6px)"; n.style.transition = "all .2s"; }, ms || 2600);
    setTimeout(() => n.remove(), (ms || 2600) + 240);
  }

  function closeModal() {
    const root = $("#modalRoot");
    root.innerHTML = "";
    confirmCb = null;
    pickerState = null;
    liveBans = null;
    opBanDraft = null;
  }
  function openModal(opts) {
    const root = $("#modalRoot");
    const cls = opts.wide ? "wide" : (opts.narrow ? "narrow" : "");
    const foot = opts.footer ? `<div class="modal-foot">${opts.footer}</div>` : "";
    root.innerHTML = `<div class="modal-overlay" data-action="modal-overlay">
      <div class="modal ${cls}" role="dialog" aria-modal="true" aria-label="${esc(opts.title || "对话框")}">
        <div class="modal-head"><h3>${esc(opts.title || "")}</h3><button class="x" data-action="close-modal" aria-label="关闭">×</button></div>
        <div class="modal-body">${opts.body || ""}</div>
        ${foot}
      </div></div>`;
    if (opts.onMount) opts.onMount(root);
  }
  function confirmModal(title, text, onYes, yesLabel, danger) {
    confirmCb = onYes;
    openModal({
      title, narrow: true, body: `<div class="setup-note">${text}</div>`,
      footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn ${danger ? "danger" : "primary"}" data-action="confirm-yes">${esc(yesLabel || "确认")}</button>`,
    });
  }

  function showExportText(txt) {
    openModal({
      title: "导出对局文本", narrow: true,
      body: `<textarea class="input" style="width:100%;height:300px;padding:9px;line-height:1.6" readonly>${esc(txt)}</textarea><div class="tiny dim" style="margin-top:7px">可全选复制到备忘录/群聊。</div>`,
      footer: `<button class="btn ghost" data-action="close-modal">关闭</button>`,
    });
  }

  // ---------------- screen OCR (optional companion) ----------------
  async function ocrFetch(path, options = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch(OCR_ORIGIN + path, Object.assign({ cache: "no-store", signal: ctrl.signal }, options));
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function renderOcrChip() {
    const btns = document.querySelectorAll('[data-action="ocr-panel"]');
    if (!btns.length) return;
    btns.forEach(btn => btn.classList.remove("ocr-online", "ocr-paused", "ocr-off", "ocr-error"));
    if (!ocr.available) {
      btns.forEach(btn => { btn.classList.add("ocr-off"); btn.title = "实时识别未连接（点此查看启动方法）"; });
      return;
    }
    const s = ocr.status || {};
    let cls = "ocr-online", title = "OCR 在线：每 1.2 秒识别商店" + (s.cards && s.cards.length ? "（" + s.cards.length + " 张）" : "");
    if (s.error && !s.paused) { cls = "ocr-error"; title = "OCR 错误：" + s.error; }
    else if (s.paused) { cls = "ocr-paused"; title = "OCR 已暂停：切回游戏后自动继续"; }
    btns.forEach(btn => { btn.classList.add(cls); btn.title = title; });
  }

  async function probeOcr(manual = false) {
    try {
      const data = await ocrFetch("/api/status");
      if (!data || data.server !== "ocr") throw new Error("不是 OCR 助手");
      ocr.available = true;
      ocr.status = data;
      ocr.lastError = "";
      renderOcrChip();
      if (!ocr.poll) ocr.poll = setInterval(pollOcr, 1500);
      if (manual) toast("实时识别已连接", "ok");
      return true;
    } catch (e) {
      ocr.available = false;
      ocr.lastError = e.message || String(e);
      renderOcrChip();
      if (manual) toast("连不上实时识别助手：请用“启动-实时识别.bat”启动", "warn", 4200);
      return false;
    }
  }

  async function pollOcr() {
    if (!ocr.available || ocr.busy) return;
    ocr.busy = true;
    try {
      const data = await ocrFetch("/api/status");
      ocr.status = data;
      if (ocr.auto && data && data.ok && data.stable && data.cards && data.cards.length >= 2 && data.seq > ocr.seq) {
        applyOcrSnapshot(data, false);
      }
      renderOcrChip();
    } catch (e) {
      ocr.lastError = e.message || String(e);
      renderOcrChip();
    } finally {
      ocr.busy = false;
    }
  }

  function applyOcrSnapshot(data, force = false) {
    if (!run || run.dead) return false;
    if (!force && document.querySelector("#modalRoot .modal")) return false;
    const cards = (data && data.cards ? data.cards : []).filter(c => c && c.name && OP.has(c.name));
    if (cards.length < 2) return false;
    const slots = E.shopSlots(run);
    // Auto mode only replaces a full shop row. After a purchase the game row has
    // an empty slot; forcing a partial OCR result into the row would shift cards.
    if (!force && cards.length !== slots) return false;
    const names = cards.slice(0, slots).map(c => c.name);
    const next = [];
    for (let i = 0; i < slots; i++) {
      const old = run.shop[i];
      if (i < names.length) next.push({ opId: names[i], frozen: !!(old && old.opId === names[i] && old.frozen) });
      else next.push(old && old.opId ? old : null);
    }
    const cur = Array.from({ length: slots }, (_, i) => (run.shop[i] && run.shop[i].opId) || "");
    const nxt = next.map(s => (s && s.opId) || "");
    const same = cur.length === nxt.length && cur.every((v, i) => v === nxt[i]);
    if (same) { ocr.seq = data.seq || ocr.seq; return true; }
    pushUndo();
    run.shop = next;
    E.log(run, "ocr", `OCR 自动录入：${names.join(" / ")}${names.length < slots ? `（识别${names.length}张，保留其余）` : ""}`);
    ocr.seq = data.seq || ocr.seq;
    if (force) toast(`已应用 OCR：${names.join(" / ")}`, "ok", 2600);
    renderAll();
    return true;
  }

  function maybeOpenOcrPanel() {
    try {
      if (new URLSearchParams(location.search).get("ocrpanel") === "1") setTimeout(() => openOcrPanel(), 700);
    } catch (e) {}
  }

  async function openOcrPanel() {    if (!ocr.available) await probeOcr(false);
    if (!ocr.available) {
      openModal({
        title: "实时识别 · 未连接", wide: true,
        body: `<div class="ocr-steps">
          <p>这个功能需要一个本地小助手：它只截取游戏窗口里的商店栏，用 Windows 自带 OCR 识别干员名，再自动填进战术台。不读内存、不注入、不改游戏。</p>
          <p><b>启动方法：</b>双击项目里的 <code>启动-实时识别.bat</code>，它会启动助手并打开 <code>http://127.0.0.1:8765/</code>。不要用旧的 <code>启动-Edge.bat</code> 开 OCR 模式。</p>
          <p><b>当前地址：</b><code>${esc(location.href)}</code>${location.protocol === "file:" ? "（file:// 下若连不上，请改用上面的启动脚本）" : ""}</p>
          <p class="dim">${esc(ocr.lastError || "连接被拒绝")}</p>
        </div>`,
        footer: `<button class="btn ghost" data-action="ocr-retry">重试连接</button><button class="btn ghost" data-action="close-modal">关闭</button>`,
      });
      return;
    }
    let data = ocr.status;
    try { data = await ocrFetch("/api/status"); ocr.status = data; } catch (e) { ocr.lastError = e.message; }
    const s = data || {};
    const cards = s.cards || [];
    const r = s.region || { left: 0.18, top: 0.70, width: 0.84, height: 0.30 };
    const stateText = s.error && !s.paused ? "错误" : s.paused ? "已暂停" : "在线";
    const dotClass = s.error && !s.paused ? "error" : s.paused ? "paused" : "online";
    const cardHtml = cards.length ? cards.map(c => `<span class="ocr-card">${esc(c.name)}<span>${c.score != null ? Math.round(c.score * 100) : "-"}%</span></span>`).join("") : '<span class="tiny dim">还没有识别结果。切回游戏 2 秒后再打开这里。</span>';
    const slots = run ? E.shopSlots(run) : 0;
    const mismatch = slots > 0 && cards.length > 0 && cards.length !== slots;
    const matchHint = slots ? `<div class="ocr-hint" style="color:${mismatch ? "var(--amber)" : "var(--dim)"}">工具等级 ${run.level} → ${slots} 个商店格；本次识别 ${cards.length} 张。${mismatch ? "数量不一致：请先校正等级/识别区域；自动模式不会覆盖缺格的行。" : ""}</div>` : "";
    const shot = OCR_ORIGIN + "/api/screenshot?ts=" + Date.now();
    openModal({
      title: "实时识别 · 屏幕 OCR", wide: true,
      body: `<div class="ocr-head"><span class="ocr-dot ${dotClass}"></span><div><b>${stateText}</b><div class="tiny dim">${s.game ? esc(s.game.title || "游戏") + (s.game.foreground ? " · 前台" : " · 非前台") : "未检测到游戏窗口"}${s.lastScan ? " · " + esc(s.lastScan.replace("T", " ")) : ""}</div></div><div class="tiny ${s.error ? "red" : "dim"}">${esc(s.error || (s.paused ? "切回游戏后自动继续" : "自动识别中"))}</div></div>
        <div class="ocr-toolbar"><label class="ocr-toggle"><input type="checkbox" data-action="ocr-auto" ${ocr.auto ? "checked" : ""}> 自动录入商店</label>
          <button class="btn sm teal" data-action="ocr-scan">立即识别</button>
          <button class="btn sm ghost" data-action="ocr-apply" ${cards.length ? "" : "disabled"}>应用当前结果</button>
          <span class="tiny dim">识别到 <b>${cards.length}</b> 张</span></div>
        <div class="ocr-cards">${cardHtml}</div>
        ${matchHint}
        <div class="ocr-shot"><img src="${shot}" alt="游戏窗口截图" onerror="this.style.display='none'"><div class="ocr-region" style="left:${(r.left * 100).toFixed(2)}%;top:${(r.top * 100).toFixed(2)}%;width:${(r.width * 100).toFixed(2)}%;height:${(r.height * 100).toFixed(2)}%"></div></div>
        <div class="ocr-region-grid">
          <label>左 %<input class="input" id="ocrL" type="number" min="0" max="95" value="${(r.left * 100).toFixed(1)}"></label>
          <label>上 %<input class="input" id="ocrT" type="number" min="0" max="95" value="${(r.top * 100).toFixed(1)}"></label>
          <label>宽 %<input class="input" id="ocrW" type="number" min="5" max="100" value="${(r.width * 100).toFixed(1)}"></label>
          <label>高 %<input class="input" id="ocrH" type="number" min="5" max="100" value="${(r.height * 100).toFixed(1)}"></label>
        </div>
        <div class="ocr-hint">橙色框 = 当前识别区域（相对游戏窗口，含标题栏）。默认覆盖底部商店栏；如果识别不到，把“上/高”调整到卡片名字那一行。截图是最近一次游戏在前台时抓取的；切回网页会暂停扫描，但保留结果。</div>
        <div class="ocr-hint">${run ? "自动录入会覆盖商店格；如果识别错，关闭自动/手动改牌即可。装备栏不会被当成干员。" : "进入对局后，识别结果才会自动填入商店。"} 仅读取屏幕，不读取游戏内存。</div>`,
      footer: `<div class="left"><button class="btn sm ghost" data-action="ocr-save-region">保存识别区域</button><button class="btn sm ghost" data-action="ocr-refresh">刷新</button><button class="btn sm danger" data-action="ocr-stop">停止助手</button></div><button class="btn ghost" data-action="close-modal">关闭</button>`,
    });
  }

  // ---------------- setup ----------------
  function renderSetup(keepScroll = true) {
    const y = keepScroll ? window.scrollY : 0;
    $("#setup").classList.remove("hidden");
    $("#game").classList.add("hidden");
    $("#boot").classList.add("hidden");
    const d = draft;
    $("#setupSteps").querySelectorAll(".step").forEach(el => {
      const n = +el.dataset.step;
      el.classList.toggle("active", n === d.step);
      el.classList.toggle("done", n < d.step);
    });
    $("#resumeCard").innerHTML = savedRun ? `
      <div class="resume-card">
        <div><h3>检测到未完成的对局</h3><p>第 ${savedRun.round} 回合 · ${esc(E.mode(savedRun).name)} · ${savedRun.level}本 · 生命 ${savedRun.hp}</p></div>
        <div class="resume-actions"><button class="btn ghost" data-action="discard-run">放弃</button><button class="btn primary" data-action="continue-run">继续对局</button></div>
      </div>` : "";
    $("#setupBody").innerHTML = d.step === 1 ? step1() : d.step === 2 ? step2() : step3();
    $("#setupFoot").innerHTML = d.step === 1
      ? `<button class="btn ghost" data-action="load-demo">载入演示</button>
         <div style="display:flex;gap:8px;margin-left:auto">
           <button class="btn ghost" data-action="quick-start">快速开始</button>
           <button class="btn primary" data-action="step-next">下一步 · 策略与意向</button>
         </div>`
      : d.step === 2
        ? `<button class="btn ghost" data-action="step-back">上一步</button>
           <button class="btn primary" data-action="step-next" style="margin-left:auto">下一步 · 开局核对</button>`
        : `<button class="btn ghost" data-action="step-back">上一步</button>
           <div style="display:flex;gap:8px;margin-left:auto">
             <button class="btn ghost" data-action="load-demo">载入演示</button>
             <button class="btn primary" data-action="start-run">进入战场</button>
           </div>`;
    $("#setup").scrollTop = 0;
    window.scrollTo(0, y);
  }

  function modeCard(id, m) {
    const on = draft.modeId === id;
    return `<div class="mode-card ${on ? "on" : ""}" data-action="select-mode" data-mode="${id}" role="button" tabindex="0">
      <div class="pick"></div><h3>${esc(m.name)}</h3>
      <div class="meta"><span>${esc(m.type)}</span><span>${m.rounds}回合</span><span>禁${m.banCore}核心/${m.banExtra}附加</span></div>
      <div class="tagline">升级基础费 ${m.upgradeCosts.join(" / ")} · 领袖第${m.boss}回合${m.hidden ? ` · 隐秘${m.hidden}` : ""}</div>
    </div>`;
  }

  function banChip(b, kind, limit) {
    const on = draft.bans[kind].includes(b.name);
    const full = draft.bans[kind].length >= limit;
    const dis = !on && full;
    return `<button class="chip ${on ? "on" : ""} ${dis ? "disabled" : ""}" style="${bondStyle(b.name)}" data-action="toggle-ban" data-kind="${kind}" data-name="${esc(b.name)}" ${dis ? "disabled" : ""}>${esc(b.name)}</button>`;
  }

  function step1() {
    const m = DATA.economy.modes[draft.modeId] || DATA.economy.modes[DATA.economy.defaultMode];
    const t = tempRun();
    const derived = E.bannedOperators(t);
    const cores = DATA.bonds.filter(b => b.kind === "core" && !(m.excludeBonds || []).includes(b.name));
    const extras = DATA.bonds.filter(b => b.kind === "extra" && b.bannable && !(m.excludeBonds || []).includes(b.name));
    const excluded = DATA.bonds.filter(b => (m.excludeBonds || []).includes(b.name)).map(b => b.name);
    return `
      <div class="setup-section">
        <h2>模拟模式</h2>
        <div class="mode-grid">${Object.entries(DATA.economy.modes).map(([id, mm]) => modeCard(id, mm)).join("")}</div>
        <p class="hint" style="margin-top:8px">当前规程通常为 <b>5 个核心 + 5 个附加</b> 禁用。个人模拟的任务简报会把 10 个核心盟约分成两组，你选一组出战，<b>未选的那组 5 个核心盟约全部禁用</b>；把未选组勾到下面即可。</p>
      </div>
      <div class="setup-section">
        <h2>本局禁用 · 盟约</h2>
        <p class="hint">开局战斗预览会显示被禁用的盟约。按游戏内实际禁用选择；工具会自动推导因此不进调配池的干员，并在所有推荐中排除。协防干员、独行、绝技、调和不会被禁。</p>
        ${excluded.length ? `<p class="hint" style="color:var(--amber)">当前模式不出现：${excluded.map(esc).join("、")}（这些盟约不可选，也不会进入推荐）。</p>` : ""}
        <div class="ban-cols">
          <div class="ban-group">
            <h3>核心盟约 <em>${draft.bans.core.length} / ${m.banCore}</em></h3>
            <p>${m.banCore === 5 ? "当前规程：5 个核心盟约" : "按游戏内实际禁用选择"}</p>
            <div class="chips">${cores.map(b => banChip(b, "core", m.banCore)).join("")}</div>
          </div>
          <div class="ban-group">
            <h3>附加盟约 <em>${draft.bans.extra.length} / ${m.banExtra}</em></h3>
            <p>${m.banExtra === 5 ? "当前规程：5 个附加盟约" : "按游戏内实际禁用选择"}</p>
            <div class="chips">${extras.map(b => banChip(b, "extra", m.banExtra)).join("")}</div>
          </div>
        </div>
        <div class="ban-summary">
          <span>受影响干员 <b>${derived.length}</b> 名 <span class="dim">（所有核心/非核心盟约都被禁的干员）</span></span>
          <span class="names">${derived.slice(0, 12).map(esc).join("、")}${derived.length > 12 ? "…" : ""}</span>
        </div>
        ${draft.bans.ops.length ? `<div class="ban-warn">额外排除：${draft.bans.ops.map(esc).join("、")} <button class="btn xs ghost" data-action="open-op-bans">修改</button></div>` : ""}
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
          <button class="btn sm ghost" data-action="open-op-bans">额外排除干员（未持有/不想玩）</button>
          <button class="btn sm ghost" data-action="clear-bans">清空禁用</button>
          <button class="btn sm ghost" data-action="open-derived">查看全部受影响干员</button>
        </div>
      </div>
      <div class="setup-section">
        <h2>数据口径</h2>
        <div class="setup-note">
          本工具不读取游戏内存。资金/升级费默认按社区解包口径：收入约 <b>min(3+回合, 12)</b>，升级基础费 <b>${m.upgradeCosts.join(" / ")}</b>（每回合-1，升级后重置）。
          若与游戏内显示不同，进入战场后可在“资金规划”里一键校准升级费；当前资金永远以你输入的为准。
        </div>
      </div>`;
  }

  function step2() {
    const t = tempRun();
    const recs = E.recommendCores(t);
    const selectedCore = draft.targets.core[0] || "";
    const extraRecs = selectedCore ? E.recommendTargets(t, selectedCore) : [];
    const strat = draft.strategyId ? STRAT.get(draft.strategyId) : null;
    return `
      <div class="setup-section">
        <h2>策略 · 由你选择</h2>
        <p class="hint">策略决定初始生命值与指令。工具不会替你选策略，只会在对局中提醒指令时机、解锁条件和可用次数。策略库包含规程与下半期常用策略；若游戏内列表不同，以游戏内为准。</p>
        <div class="strat-tools">
          <input class="input" id="stratSearch" placeholder="搜索策略名 / 效果关键词，例如：运营、资金、寻呼模块">
          <button class="btn sm ghost" data-action="select-strategy" data-name="">不预设策略</button>
        </div>
        <div class="strategy-grid" id="strategyGrid">
          ${DATA.strategies.map(s => `<div class="strategy-card ${draft.strategyId === s.name ? "on" : ""}" data-action="select-strategy" data-name="${esc(s.name)}" data-search="${esc(s.name + " " + s.tag + " " + s.short + " " + s.effect)}">
            <h4>${esc(s.name)}<span>HP ${s.hp}</span></h4><div class="st-tag">${esc(s.tag)}</div><div class="st-short">${esc(s.short)}</div>
          </div>`).join("")}
        </div>
        ${strat ? `<div class="setup-note" style="margin-top:10px"><b>${esc(strat.name)}</b> · ${esc(strat.short)}<br><span class="dim">${esc(strat.effect)}</span>${strat.command ? `<br><span class="teal">指令：${esc(strat.command.name)} · 消耗${strat.command.cost} · ${esc(strat.command.uses)}</span>` : ""}</div>` : ""}
      </div>
      <div class="setup-section">
        <h2>个人意向 · 运营风格</h2>
        <div class="playstyle-grid">
          ${DATA.playstyles.map(p => `<div class="playstyle-card ${draft.playstyle === p.id ? "on" : ""}" data-action="select-playstyle" data-id="${p.id}">
            <h4>${esc(p.name)}</h4><p>${esc(p.desc)}</p></div>`).join("")}
        </div>
      </div>
      <div class="setup-section">
        <h2>本局主盟约 · 推荐</h2>
        <p class="hint">根据当前禁用推导：可用成员数、T5/T6 数量、成员之间的小盟约协同。主盟约影响购买评分与“差1激活”的优先级；不选也能用，只是建议会更平均。</p>
        <div class="target-grid">
          <div>
            <div class="core-list">
              ${recs.map(r => `<div class="core-card ${draft.targets.core.includes(r.name) ? "on" : ""}" style="--c:${BOND.get(r.name).color}" data-action="toggle-target-core" data-name="${esc(r.name)}">
                <div class="cc-bar"></div><div class="cc-main"><h4>${esc(r.name)} <em>${r.members}名可用 · 推荐分 ${r.score}</em></h4><p>${esc(r.reasons.join(" · "))}</p></div>
                <div class="score">${draft.targets.core.includes(r.name) ? "已选" : "+"}</div></div>`).join("")}
            </div>
            <div style="display:flex;gap:8px;margin-top:8px"><button class="btn sm ghost" data-action="apply-recommended">采用推荐（前2）</button><button class="btn sm ghost" data-action="clear-targets">清空主盟约</button></div>
          </div>
          <div>
            <h3 style="font-size:10px;letter-spacing:.12em;color:var(--muted);margin:0 0 8px">副盟约 / 小盟约</h3>
            ${selectedCore ? `<div class="chips">${extraRecs.map(x => `<button class="chip ${draft.targets.extra.includes(x.name) ? "sel" : ""}" style="${bondStyle(x.name)}" data-action="toggle-target-extra" data-name="${esc(x.name)}">${esc(x.name)} <span class="dim">${x.count}人</span></button>`).join("") || '<span class="dim small">该核心没有明显的协同小盟约</span>'}</div>` : '<div class="setup-note">先选一个主盟约，才会给出副盟约协同建议。</div>'}
            <div class="setup-note" style="margin-top:10px">主盟约最多 2 个；副盟约最多 3 个。它们只影响评分权重，不会限制你买牌。</div>
          </div>
        </div>
      </div>
      <div class="setup-section">
        <h2>起始状态</h2>
        <p class="hint">新开局按第1回合填；如果从对局中途接管，直接填当前回合/等级/生命/资金即可，工具会从这一刻开始建议。</p>
        <div class="start-grid">
          <label class="field"><span>回合</span><input class="input num" id="startRound" type="number" min="1" max="15" value="${draft.round}"></label>
          <label class="field"><span>调度中心等级</span><input class="input num" id="startLevel" type="number" min="1" max="${DATA.economy.maxLevel || 6}" value="${draft.level}"></label>
          <label class="field"><span>目标生命</span><input class="input num" id="startHp" type="number" min="1" max="99" value="${draft.hp}"></label>
          <label class="field"><span>当前资金</span><input class="input num" id="startGold" type="number" min="0" max="99" value="${draft.gold}"></label>
          <label class="field"><span>本回合收入（参考）</span><input class="input num" id="startIncome" type="number" value="${E.incomeForRound(t, draft.round)}" disabled></label>
        </div>
        <div style="display:flex;gap:8px;margin-top:8px"><button class="btn sm ghost" data-action="fill-income">按标准收入填入资金</button><span class="tiny dim" style="align-self:center">若策略是坎诺特/老鲤，收入规则会自动修正。</span></div>
      </div>`;
  }

  function step3() {
    const t = tempRun();
    const m = E.mode(t);
    const strat = draft.strategyId ? STRAT.get(draft.strategyId) : null;
    const derived = E.bannedOperators(t);
    const coreTargets = draft.targets.core.length ? draft.targets.core.join(" / ") : "未选择";
    const extraTargets = draft.targets.extra.length ? draft.targets.extra.join(" / ") : "未选择";
    return `
      <div class="setup-section">
        <h2>开局核对 · 先看禁用</h2>
        <div class="setup-note" style="border-left-color:var(--red);background:rgba(226,100,100,.045)">
          <b style="color:#f0b0b0">本局禁用核心：</b>${draft.bans.core.map(esc).join("、") || "无记录"}<br>
          <b style="color:#f0b0b0">本局禁用附加：</b>${draft.bans.extra.map(esc).join("、") || "无记录"}<br>
          <b style="color:#f0b0b0">受影响干员：</b>${derived.length} 名${derived.length ? `（${esc(derived.slice(0, 18).join("、"))}${derived.length > 18 ? "…" : ""}）` : ""}
        </div>
      </div>
      <div class="setup-section">
        <h2>本局配置</h2>
        <div class="summary-grid">
          <div class="summary-card"><h4>模拟 / 起始</h4><div class="v">${esc(m.name)} · 第${draft.round}回合</div><div class="sub">${draft.level}本 · 生命${draft.hp} · 资金${draft.gold} · ${esc(m.type)} · 领袖第${m.boss}回合</div></div>
          <div class="summary-card"><h4>策略</h4><div class="v">${strat ? esc(strat.name) : "不预设"}</div><div class="sub">${strat ? esc(strat.short) : "进入战场后也可以补选；工具只做提醒"}</div></div>
          <div class="summary-card"><h4>运营意向</h4><div class="v">${esc(E.playstyle(t).name)}</div><div class="sub">${esc(E.playstyle(t).desc)}</div></div>
          <div class="summary-card"><h4>主 / 副盟约</h4><div class="v">${esc(coreTargets)}</div><div class="sub">副：${esc(extraTargets)}</div></div>
        </div>
        <div class="checklist">
          <label class="check-row"><input type="checkbox" id="chkBan" ${draft.checklist && draft.checklist.ban ? "checked" : ""}><span><b>我已核对游戏内禁用盟约与不会进池的干员。</b><br>进入战场时还会再弹一次开局提醒，确认后才开始记录。</span></label>
          <label class="check-row"><input type="checkbox" id="chkStrat" ${draft.checklist && draft.checklist.strat ? "checked" : ""}><span><b>策略/指令已确认（可跳过）。</b><br>策略由你选择，工具不代选。</span></label>
          <label class="check-row"><input type="checkbox" id="chkTeam" ${draft.checklist && draft.checklist.team ? "checked" : ""}><span><b>自选编队/预设干员已确认。</b><br>工具不读取你的干员持有与编队。</span></label>
          <label class="check-row"><input type="checkbox" id="chkShop" ${draft.checklist && draft.checklist.shop ? "checked" : ""}><span><b>第1回合商店已准备好录入（可进入后再录）。</b><br>在商店面板输入干员名，回车即可填入空位。</span></label>
        </div>
      </div>
      <div class="setup-section">
        <h2>准备进入</h2>
        <div class="setup-note">进入后：先确认禁用提醒 → 录入本回合商店 → 看右侧“本回合建议” → 每回合结束点“结束休整”。所有操作会自动保存，关掉网页也不会丢。</div>
      </div>`;
  }

  // ---------------- start / demo ----------------
  function startRun() {
    const d = draft;
    document.body.classList.remove("focus-mode");
    run = E.createRun({
      modeId: d.modeId, strategyId: d.strategyId, playstyle: d.playstyle,
      bans: { core: d.bans.core.slice(), extra: d.bans.extra.slice(), ops: d.bans.ops.slice() },
      targets: { core: d.targets.core.slice(), extra: d.targets.extra.slice() },
      round: d.round, level: d.level, hp: d.hp, gold: d.gold,
      notes: d.notes || "",
    });
    run.confirmedBans = false;
    undoStack = [];
    saveRun();
    showGame();
    renderAll();
    openBanReminder();
  }

  function makeDemoRun() {
    const r = E.createRun({
      modeId: "single_normal", strategyId: "杰西卡", playstyle: "balanced",
      bans: { core: ["炎", "卡西米尔", "乌萨斯", "阿戈尔", "伊比利亚"], extra: ["灵巧", "投资人", "突袭", "远见", "精准"] },
      targets: { core: ["叙拉古"], extra: ["迅捷", "奥术"] },
      round: 6, level: 5, hp: 22, gold: 11, confirmedBans: true,
    });
    r.confirmedBans = true;
    r.layers = { "叙拉古": 22, "迅捷": 18, "奥术": 12, "远见": 12 };
    r.spent = 64;
    let n = 0;
    const add = (loc, name, golden) => { const u = { uid: "demo" + (++n), opId: name, golden: !!golden }; r[loc].push(u); return u; };
    ["拉普兰德", "奥斯塔", "忍冬", "铃兰", "贝洛内", "伺夜"].forEach(x => add("board", x));
    ["荒芜拉普兰德", "灵知", "华法琳", "妮芙", "黑键"].forEach(x => add("bench", x));
    r.shop = [
      { opId: "荒芜拉普兰德", frozen: false },
      { opId: "妮芙", frozen: false },
      { opId: "灵知", frozen: false },
      { opId: "华法琳", frozen: false },
      { opId: "黑键", frozen: false },
    ];
    r.log.unshift({ t: Date.now(), round: 6, type: "round", text: "演示对局：叙拉古6名已成型，商店出现关键牌" });
    return r;
  }

  function loadDemo() {
    run = makeDemoRun();
    undoStack = [];
    saveRun();
    showGame();
    renderAll();
    toast("已载入演示对局：叙拉古6名 / 禁用8盟约", "ok", 3200);
    maybeOpenOcrPanel();
    if (new URLSearchParams(location.search).get("debug") === "1") {      setTimeout(() => {
        const w = window.innerWidth;
        const bad = Array.from(document.querySelectorAll("*")).filter(el => {
          const r = el.getBoundingClientRect();
          return r.right > w + 1 || r.width > w + 1;
        }).slice(0, 30).map(el => `${el.tagName}.${el.className} w=${Math.round(el.getBoundingClientRect().width)} r=${Math.round(el.getBoundingClientRect().right)}`);
        const pre = document.createElement("pre");
        pre.id = "debugOut";
        pre.textContent = `innerWidth=${w} scrollWidth=${document.documentElement.scrollWidth}\n` + bad.join("\n");
        document.body.appendChild(pre);
      }, 900);
    }
  }

  function showGame() {
    $("#setup").classList.add("hidden");
    $("#game").classList.remove("hidden");
    $("#boot").classList.add("hidden");
    const m = E.mode(run);
    $("#seasonLabel").textContent = `${m.name} · ${DATA.meta.season}`;
    window.scrollTo(0, 0);
  }
  function showSetup() {
    document.body.classList.remove("focus-mode");
    $("#game").classList.add("hidden");
    $("#setup").classList.remove("hidden");
    renderSetup();
  }

  // ---------------- game render ----------------
  function pushUndo() {
    if (!run) return;
    undoStack.push(JSON.stringify(run));
    if (undoStack.length > 40) undoStack.shift();
  }
  function undo() {
    if (!undoStack.length) { toast("没有可撤销的操作", "warn"); return; }
    run = normalizeRun(JSON.parse(undoStack.pop()));
    saveRun(); renderAll(); toast("已撤销");
  }

  function renderAll() {
    if (!run) return;
    try {
    normalizeRun(run);
    const hadFocus = document.activeElement && document.activeElement.id === "quickInput";
    const activeVal = hadFocus ? document.activeElement.value : "";
    renderTopStats();
    renderBanBar();
    renderSetupSummary();
    renderStrategyPanel();
    renderBondPanel();
    renderShop();
    renderBoard();
    renderAdvisor();
    renderPlan();
    renderLog();
    renderPip();
    renderOcrChip();
    const errEl = document.getElementById("appError");
    if (errEl) errEl.remove();
    window.__spRenderError = null;
    saveRun();
    if (hadFocus || focusQuickAfterRender) {
      const q = $("#quickInput");
      if (q) { q.focus(); q.value = activeVal; try { q.setSelectionRange(q.value.length, q.value.length); } catch (e) {} }
      focusQuickAfterRender = false;
    }
    } catch (e) {
      console.error(e);
      try { saveRun(); } catch (e2) {}
      if (window.__spRenderError !== e.message) {
        window.__spRenderError = e.message;
        const pre = document.createElement("pre");
        pre.id = "appError";
        pre.style.cssText = "position:fixed;left:12px;right:12px;bottom:64px;z-index:200;max-height:40vh;overflow:auto;background:#2a1010;color:#ffd7d7;border:1px solid #e26464;padding:10px;font:11px/1.5 monospace;white-space:pre-wrap";
        pre.textContent = "渲染出错（数据已自动保存，可刷新重试）：\n" + (e && e.stack || e);
        document.body.appendChild(pre);
      }
    }
  }

  function renderTopStats() {
    const m = E.mode(run);
    const up = E.getUpgradeCost(run);
    const income = E.incomeForRound(run, run.round);
    $("#topStats").innerHTML = `
      <div class="stat"><span class="k">回合</span><span class="v">${run.round}<small>/${m.boss}</small></span></div>
      <div class="stat gold" data-action="edit-status" role="button" tabindex="0" title="点击校正资金/生命/等级"><span class="k">资金</span><span class="v">${run.gold}</span><span class="sub">+${income}</span></div>
      <div class="stat level" data-action="edit-status" role="button" tabindex="0"><span class="k">本</span><span class="v">${run.level}</span><span class="sub">升级 ${up == null ? "MAX" : up}</span></div>
      <div class="stat hp" data-action="edit-status" role="button" tabindex="0"><span class="k">生命</span><span class="v">${run.hp}</span><span class="sub">${esc(m.name)}</span></div>
      <div class="stat"><span class="k">已花</span><span class="v">${run.spent}</span></div>
      <div class="stat"><span class="k">阶段</span><span class="v" style="font-size:13px">${run.dead ? "结束" : run.finished ? "通关" : "休整"}</span></div>`;
  }

  function renderBanBar() {
    const sum = E.banSummary(run);
    const chips = [...sum.core.map(n => `<span class="bond-dot" style="${bondStyle(n)}">${esc(n)}</span>`), ...sum.extra.map(n => `<span class="bond-dot" style="${bondStyle(n)}">${esc(n)}</span>`)].join("");
    $("#banBar").innerHTML = `<span class="lb">BAN</span>
      <div class="bans">${chips || '<span class="dim">未记录禁用（可在菜单补录）</span>'}</div>
      <span class="ops">受影响干员 <b>${sum.opCount}</b> · <button class="btn xs ghost" data-action="open-bans">查看/修改</button></span>`;
  }

  function renderSetupSummary() {
    const m = E.mode(run);
    const s = E.strategy(run);
    const p = E.playstyle(run);
    const t = run.targets.core.length ? run.targets.core : [];
    $("#setupSummary").innerHTML = `<div class="panel-head"><h2><i></i>本局条件</h2><div class="tools"><button class="btn xs ghost" data-action="open-bans">禁用</button><button class="btn xs ghost" data-action="open-strategy">策略</button></div></div>
      <div class="panel-body" style="display:flex;flex-direction:column;gap:7px">
        <div class="reminder-line"><span>模式</span><b>${esc(m.name)} · 第${run.round}/${m.boss}回合</b></div>
        <div class="reminder-line"><span>策略</span><b>${s ? esc(s.name) : "未预设"}</b></div>
        <div class="reminder-line"><span>意向</span><b>${esc(p.name)}</b></div>
        <div class="reminder-line"><span>主盟约</span><b>${t.map(x => `<span class="bond-dot" style="${bondStyle(x)}">${esc(x)}</span>`).join(" ") || "未选择"}</b></div>
        <div class="reminder-line"><span>副盟约</span><b>${run.targets.extra.map(x => `<span class="bond-dot" style="${bondStyle(x)}">${esc(x)}</span>`).join(" ") || "—"}</b></div>
        <div class="tiny dim" style="margin-top:2px">禁用 ${run.bans.core.length + run.bans.extra.length} 个盟约 · 排除 ${E.bannedOperators(run).length} 名干员</div>
      </div>`;
  }

  function strategyTips(run) {
    const s = E.strategy(run);
    const p = E.playstyle(run);
    const tips = [];
    if (!s) {
      tips.push("未预设策略：按主盟约成型，资金每回合尽量花完；右侧“指令”栏会留空。");
      tips.push("可在任意回合点“更换”补选；策略本身不影响已获得的干员。");
    } else {
      const map = {
        "坎诺特": "休整结束尽量保留≥5资金：下回合额外+1；资金可继承，不要按普通局清零。",
        "老鲤": "R1/R2基础资金为0：只买1费过渡或空过；R3拿15金+2/4阶干员，优先升3本再补核心。",
        "杰西卡": "R4/7/10/13拿寻呼模块：优先给主盟约干员，免费补1名；别在模块回合前把钱花光。",
        "琳琅诗怀雅": "累计花费60解锁指令，120升级为拿2名；前期可用低费牌凑消费，但别影响主盟约。",
        "小贾斯汀": "每回合点一次，期望3.5金；高roll后冷却长，别把关键升级押在它身上。",
        "雅拉": "需要高1阶牌时用，每回合3次；低本刷新收益低，留到4本后。",
        "渡桥": "每场1次3金特殊刷新：留到升5/6后，找场上干员复制/补三连。",
        "鸭爵": "R5起优先击杀赏金敌人，+1资金；但别为追赏金漏怪掉血。",
        "寻宝人": "每场放1个宝藏到后排/角落；守住=+1资金，CD3。",
        "玛恩纳": "买卡西米尔前看下回合返金（每回合至多3）；适合卡西米尔主盟约。",
        "华法琳": "保持多等阶阵容：每个不同等阶都能吃+1层；3/5本升级额外+1。",
        "陈": "精锐收益高：优先三连/大嘴莫布；弱点伤害适合高防敌人。",
        "阿米娅": "不要只堆一个盟约：3/4/5种激活分别+20/30/40%。",
        "大帝": "再部署体系：卡西米尔/远牙/砾；频繁部署触发减再部署。",
        "卡莱莎": "献祭流：前排放易死单位，换全队攻击+20%/次（最多200%）。",
        "伊奥莱塔·罗素": "精锐数量决定加成：优先三连，别散养低质量牌。",
        "歌利亚": "40血可卖血换经济；但别跌破关键波次，留容错。",
        "桑葚": "护盾给最右侧/主C；R7升级35%，配合高频攻击干员。",
        "但书": "R4解锁后给主盟约核心+9层；CD3，卡着关键战斗用。",
        "夕": "复制精锐/装备：留给主C或关键转职，别复制白板。",
        "缪尔赛思": "立即精锐1名：给主C/关键三连，每场1次。",
        "信仰搅拌机": "联合限定：与最低血量队友换血拿钱（≤10），注意别把自己换死。",
        "巫恋": "每回合首次卖初始干员=与商店随机1名交换；可白嫖换牌。",
        "三船光平": "卖1名干员换全盟约层数；卖高阶层数更多，适合收尾。",
        "“追随者们”": "每回合2选1指令：缺经济选钱/刷新，缺战力选精锐/层数。",
        "Mechanist": "装备合并后3选1；主动刷装备2次/回合，适合装备流/维多利亚。",
        "松桐": "偶数回合白拿商店1名；进回合前先看商店质量。",
        "贾维": "每6次主动刷新送叙拉古；刷新时优先凑6次。",
        "娜仁图亚": "偶数回合2装备选1；萨尔贡6效果改为装备共享。",
        "“变形者集群”": "每5回合1个转职球；给关键干员开额外盟约，注意装备组合。",
        "森蚺": "R1特殊干员4装备位；装备优先堆给它。",
        "Touch": "至少2名精锐才变Touch；优先三连。",
        "百炼嘉维尔": "指定主C下次战斗立即复活+2次；适合前排/易死核心。",
        "天空盒": "装备降价可叠加；买装备前先用，别浪费。",
        "风丸": "每回合2次同阶变身：把废牌变成主盟约/对子。",
        "妮芙": "恐惧地块放必经之路；R4/8/12升级增加次数。",
        "大嘴莫布": "消耗1让主C下次战斗变精锐；配合精锐加成策略。",
        "奥达": "R3/6/9/12/14送装备；装备流可围绕。",
        "芬": "R8/10/12/14信标：销毁1名换同阶2选1，适合清废牌。",
        "Misery": "指定干员下次首次受伤即倒，召唤最右整备区；用于换人/触发击倒。",
        "昆图斯": "R4后把低阶变高一阶随机；赌核心/补曲线。",
        "铃兰": "触发1名干员“获得时”特质；配合叠层/经济获得时。",
        "苏苏洛": "让“休整期结束时”特质额外触发1次；配合远见/奇迹/助力。",
      };
      if (map[s.id]) tips.push(map[s.id]);
      if (s.command) tips.push(`指令【${s.command.name}】：${s.command.uses}，消耗${s.command.cost}；需要时在游戏内执行后回来点“记录使用”。`);
      if (s.flags && s.flags.carryGold) tips.push("资金保留：每回合结束不要把“清零”当成默认，留5以上吃+1。");
      if (s.flags && s.flags.spendUnlock) tips.push("累计消费解锁：买牌/升级/刷新都计入，别把消费留到太晚。");
    }
    const pace = {
      fast: "速本节奏：R2升2、R3升3、R5升4、R7升5、R10升6；资金不够时优先升本能等，别硬刷。",
      balanced: "稳健节奏：R2-R3升2/3本，R5左右4本，R8左右5本；每回合至少买1张有效牌。",
      greed: "贪经济：优先远见/奇迹/投资人，整备区留对应干员计数；刷新前看免费/奇迹层数。",
      stabilize: "苟血：优先激活与即时战力，刷新≤1/回合；血量<15停止裸升。",
    };
    tips.push(pace[p.id] || pace.balanced);
    return uniq(tips).slice(0, 4);
  }

  function commandHtml() {
    const s = E.strategy(run);
    const tips = strategyTips(run);
    if (!s) return `<div class="strategy-empty">未预设策略。<br><button class="btn sm ghost" data-action="open-strategy">选择策略</button><ul class="strategy-tips">${tips.map(t => `<li>${esc(t)}</li>`).join("")}</ul></div>`;
    let cmdHtml = "";
    if (s.command) {
      const st = E.commandState(run, s.command.name);
      let usesText = st.perRun ? `${st.used}/${st.limit} 场` : `${st.used}/${st.limit} 回合`;
      let lockText = st.locked ? "未解锁" : st.cd > 0 ? `冷却 ${st.cd}` : st.used >= st.limit ? "次数用尽" : "可用";
      cmdHtml = `<div class="command-box">
        <h4>${esc(s.command.name)} <span>${usesText} · ${lockText}</span></h4>
        <div class="command-meta"><span>消耗 <b>${s.command.cost || 0}</b></span><span>目标 <b>${esc(s.command.target || "—")}</b></span>${s.command.cooldown ? `<span>冷却 <b>${s.command.cooldown}</b></span>` : ""}${s.command.coop ? `<span class="tag">联合限定</span>` : ""}</div>
        <button class="btn sm ${st.canUse ? "teal" : "ghost"}" data-action="use-command" data-id="${esc(s.command.name)}" ${st.canUse ? "" : "disabled"}>记录使用</button>
      </div>`;
    }
    const events = E.strategyEvents(run, run.round);
    const evHtml = events.length ? `<div class="events">${events.map(e => `<label class="event-row ${e.done ? "done" : ""}"><input type="checkbox" data-action="toggle-event" data-key="${esc(e.key)}" ${e.done ? "checked" : ""}><span><b>R${run.round}</b>${esc(e.text)}</span></label>`).join("")}</div>` : "";
    const future = (s.events || []).filter(e => e.round > run.round).slice(0, 3);
    const futureHtml = future.length ? `<div class="strategy-future"><span>后续</span>${future.map(e => `<b>R${e.round}</b> ${esc(e.text)}`).join(" · ")}</div>` : "";
    let unlock = "";
    if (s.flags && s.flags.spendUnlock) {
      const thresholds = s.flags.spendUnlock;
      const next = thresholds.find(v => run.spent < v);
      unlock = `<div style="margin-top:7px"><div class="tiny dim">累计花费 ${run.spent}${next ? ` / ${next}` : " · 已满级"}</div><div class="alloc-bar" style="height:4px"><div class="alloc-seg buy" style="width:${next ? Math.min(100, run.spent / next * 100) : 100}%"></div></div></div>`;
    }
    const econ = [];
    if (s.flags && s.flags.carryGold) econ.push("资金保留");
    if (s.flags && s.flags.incomeOverride) econ.push("收入变更");
    if (s.flags && s.flags.goldPerBoughtBond) econ.push("购买返资金");
    if (s.flags && s.flags.refreshReward) econ.push("刷新奖励");
    return `<div class="strategy-current">
      <h3>${esc(s.name)} <span class="hp">HP ${s.hp}</span></h3>
      <div class="s-tag">${esc(s.tag)} · ${esc(s.short)}</div>
      <p>${esc(s.effect.replace(/\n/g, " ").slice(0, 150))}${s.effect.length > 150 ? "…" : ""}</p>
      <ul class="strategy-tips">${tips.map(t => `<li>${esc(t)}</li>`).join("")}</ul>
      ${econ.length ? `<div class="strategy-econ">${econ.map(x => `<span class="tag teal">${esc(x)}</span>`).join("")}</div>` : ""}
      ${unlock}
      ${cmdHtml}
      ${evHtml}
      ${futureHtml}
      <div style="display:flex;gap:6px;margin-top:9px"><button class="btn xs ghost" data-action="open-strategy">更换</button><button class="btn xs ghost" data-action="strategy-detail">详情</button></div>
    </div>`;
  }

  function renderStrategyPanel() {
    $("#strategyPanel").innerHTML = `<div class="panel-head"><h2><i></i>策略与指令</h2><div class="tools"><span class="tiny dim">R${run.round}</span></div></div><div class="panel-body">${commandHtml()}</div>`;
  }

  function renderBondPanel() {
    const oldScroll = (document.getElementById("bondList") || {}).scrollTop || 0;
    const states = E.bondStates(run);
    const order = { core: 0, extra: 1 };
    const sorted = states.slice().sort((a, b) => {
      if (a.banned !== b.banned) return a.banned ? 1 : -1;
      if (a.active !== b.active) return a.active ? -1 : 1;
      if (a.near !== b.near) return a.near ? -1 : 1;
      if (b.count !== a.count) return b.count - a.count;
      return (order[a.kind] - order[b.kind]) || a.name.localeCompare(b.name, "zh");
    });
    const visible = bondFilter === "active" ? sorted.filter(s => s.active || s.count > 0) : sorted;
    const rows = visible.map(s => {
      const open = openBonds.has(s.name);
      const stage = s.stage2 ? "II" : s.active ? "I" : "";
      const layerable = !["调和", "协防干员", "独行", "绝技"].includes(s.name);
      return `<div class="bond-row ${s.active ? "active" : ""} ${s.near ? "near" : ""} ${s.banned ? "banned" : ""}" style="${bondStyle(s.name)}" data-action="bond-row" data-name="${esc(s.name)}">
        <div class="bond-main">
          <span class="bond-name">${esc(s.name)}</span>
          <span class="bond-count"><b>${s.banned ? "禁" : s.count}</b><span class="need">/${s.need}</span></span>
          ${stage ? `<span class="bond-stage on">${stage}</span>` : ""}
          ${s.near && s.count > 0 && !["调和", "独行", "绝技"].includes(s.name) ? `<span class="tag amber">差1</span>` : ""}
          ${s.benchCounts ? `<span class="tag">整备计数</span>` : ""}
          ${layerable ? `<span class="bond-layer"><button data-action="layer" data-name="${esc(s.name)}" data-delta="-1">−</button><span class="lv"><b>${s.layers || 0}</b>层</span><button data-action="layer" data-name="${esc(s.name)}" data-delta="1">+</button></span>` : ""}
        </div>
        <div class="bond-sub"><span>${s.kind === "core" ? "核心" : "附加"}</span>${s.banned ? "<span>本局禁用</span>" : s.active ? `<span class="tag teal">已激活${s.stage2 ? " · 二阶段" : ""}</span>` : `<span>再${s.needMore}名激活</span>`}${s.onBoard.length ? `<span>场上：${esc(s.onBoard.slice(0, 5).join("、"))}${s.onBoard.length > 5 ? "…" : ""}</span>` : ""}</div>
        ${open ? `<div class="bond-detail"><div class="eff">${esc(s.bond.short)}\n${esc(s.bond.effect)}</div>
          <div class="mem"><b>成员：</b>${s.bond.members.map(m => `<span style="color:${s.onBoard.includes(m) ? "var(--text)" : s.onBench.includes(m) ? "var(--amber)" : "var(--dim)"}">${esc(m)}</span>`).join("、") || "无固定成员"}</div>
          ${s.candidates.length ? `<div class="cand">${s.candidates.slice(0, 8).map(n => { const inShop = run.shop.some(x => x && x.opId === n); const inBench = run.bench.some(u => u.opId === n); return `<span class="${inBench ? "bench" : ""}" data-action="open-op" data-name="${esc(n)}">${esc(n)}${inShop ? "·店" : inBench ? "·备" : ""}</span>`; }).join("")}</div>` : ""}
          ${layerable ? `<div style="margin-top:6px;display:flex;gap:5px"><button class="btn xs ghost" data-action="layer" data-name="${esc(s.name)}" data-delta="5">+5层</button><button class="btn xs ghost" data-action="layer" data-name="${esc(s.name)}" data-delta="-5">−5层</button><button class="btn xs ghost" data-action="layer" data-name="${esc(s.name)}" data-delta="0">清零</button></div>` : ""}
        </div>` : ""}
      </div>`;
    }).join("");
    $("#bondPanel").innerHTML = `<div class="panel-head"><h2><i></i>盟约 · ${states.filter(s => s.active).length} 激活</h2>
      <div class="tools"><div class="bond-filter"><button class="btn xs ${bondFilter === "all" ? "teal" : "ghost"}" data-action="bond-filter" data-v="all">全部</button><button class="btn xs ${bondFilter === "active" ? "teal" : "ghost"}" data-action="bond-filter" data-v="active">有计数</button></div></div></div>
      <div class="bond-list" id="bondList">${rows || '<div class="bond-empty">没有符合条件的盟约</div>'}</div>`;
    const nl = document.getElementById("bondList");
    if (nl) nl.scrollTop = oldScroll;
  }

  function renderShop() {
    const states = E.bondStateMap(run);
    const advice = E.getShopAdvice(run);
    const scoreMap = new Map(advice.scored.map(s => [s.index, s]));
    const slots = [];
    for (let i = 0; i < E.shopSlots(run); i++) {
      const s = run.shop[i];
      if (!s || !s.opId) {
        slots.push(`<div class="shop-slot empty" data-action="slot-pick" data-index="${i}"><span style="font-family:var(--num);font-size:18px;color:var(--line2)">+</span><span>录入第${i + 1}张</span></div>`);
        continue;
      }
      const op = OP.get(s.opId);
      if (!op) { slots.push(`<div class="shop-slot empty" data-action="slot-pick" data-index="${i}">未知：${esc(s.opId)}</div>`); continue; }
      const sc = scoreMap.get(i) || E.scoreOperator(run, op.name);
      const cost = E.effectiveCost(run, op);
      const bonds = op.bonds.map(bn => { const st = states.get(bn); return `<span class="bond-dot ${st && st.active ? "on" : ""}" style="${bondStyle(bn)}">${esc(bn)}</span>`; }).join("");
      const scoreCls = sc.score >= 55 ? "hot" : sc.score >= 38 ? "good" : "";
      slots.push(`<div class="shop-slot ${s.frozen ? "frozen" : ""}" style="--tc:${tierColor(op.tier)}" data-action="open-shop-op" data-index="${i}">
        <div class="tierline"></div>
        <div class="slot-top"><span class="tier-badge">T${op.tier}</span><span class="slot-cost">${cost}</span></div>
        <div class="slot-name">${esc(op.name)}</div>
        <div class="slot-bonds">${bonds}</div>
        <div class="slot-mid"><div class="score ${scoreCls}"><b>${sc.score >= 0 ? Math.round(sc.score) : "—"}</b><span>SCORE</span></div>
          <div class="tiny dim" style="text-align:right">${sc.copies ? `持有 ${sc.copies}` : "未持有"}${sc.willMerge ? '<br><span class="amber">可三连</span>' : ""}</div></div>
        <div class="slot-reasons">${sc.reasons.slice(0, 2).map(r => `<span>${esc(r)}</span>`).join("") || '<span class="dim">暂无强联动</span>'}</div>
        <div class="slot-actions"><button class="btn sm primary" data-action="buy" data-index="${i}" ${run.gold < cost ? "disabled" : ""}>买入</button><button class="btn sm ghost" data-action="slot-pick" data-index="${i}">换</button></div>
        <button class="slot-frz ${s.frozen ? "on" : ""}" data-action="freeze" data-index="${i}" title="冻结">❄</button>
      </div>`);
    }
    const free = run.freeRefresh || 0;
    $("#shopPanel").innerHTML = `<div class="panel-head"><h2><i></i>调度中心 · Lv.${run.level}</h2>
      <div class="tools"><span class="shop-head-note">${E.shopSlots(run)}格 · 刷新${free ? `免费×${free}` : "1"}</span>
        <button class="btn xs ${free ? "teal" : "ghost"}" data-action="refresh" ${run.gold < 1 && !free ? "disabled" : ""}>↻ 刷新</button>
        <button class="btn xs ghost" data-action="manual-spend" title="买装备/其他支出时扣款">支出</button>
        <button class="btn xs ghost" data-action="clear-shop">清空</button></div></div>
      <div class="panel-body" style="padding-bottom:0"><div class="shop-grid">${slots.join("")}</div></div>
      <div class="quick-row"><span class="qicon">/</span><input class="input" id="quickInput" autocomplete="off" placeholder="快速录入：干员名/别名，回车填入；可一次粘贴多个（空格/逗号分隔）"><button class="btn sm ghost" data-action="open-shop-picker">图鉴</button><div class="quick-results" id="quickResults"></div></div>`;
  }

  function renderBoard() {
    const boardSlots = [];
    for (let i = 0; i < DATA.economy.board; i++) {
      const u = run.board[i];
      boardSlots.push(u ? unitSlot(u, true) : `<div class="unit-slot empty">空位 ${i + 1}</div>`);
    }
    const benchSlots = [];
    for (let i = 0; i < DATA.economy.bench; i++) {
      const u = run.bench[i];
      benchSlots.push(u ? unitSlot(u, false) : `<div class="unit-slot empty">${i + 1}</div>`);
    }
    const advice = E.getBenchAdvice(run).slice(0, 3);
    $("#boardPanel").innerHTML = `<div class="panel-head"><h2><i></i>战场 / 整备区</h2><div class="tools"><span class="shop-head-note">战场 ${run.board.length}/8 · 整备 ${run.bench.length}/10</span><button class="btn xs ghost" data-action="auto-deploy">按建议上阵</button></div></div>
      <div class="panel-body">
        <div class="board-cols">
          <div class="zone"><h3>战场 <span>只计不同名 · 同名1名</span></h3><div class="slots board">${boardSlots.join("")}</div></div>
          <div class="zone"><h3>整备区 <span>远见/奇迹/投资人可计数</span></h3><div class="slots bench">${benchSlots.join("")}</div></div>
        </div>
        ${advice.length ? `<div class="bench-advice">${advice.map(a => `<div class="ba"><span class="tag teal">↑</span><b>${esc(a.name)}</b><span>${esc(a.reasons.join(" · "))}</span><button class="btn xs teal" data-action="deploy" data-uid="${a.unit.uid}">上阵</button></div>`).join("")}</div>` : ""}
        <div class="board-foot"><span>点击单位可上阵/撤回/出售；“按建议上阵”只处理能激活盟约的干员。</span><span class="warn">${run.board.length >= 8 ? "战场已满" : ""}</span></div>
      </div>`;
  }

  function unitSlot(u, isBoard) {
    const op = OP.get(u.opId);
    if (!op) return `<div class="unit-slot empty">未知</div>`;
    return `<div class="unit-slot ${u.golden ? "golden" : ""}" style="--tc:${tierColor(op.tier)}" data-action="unit-menu" data-uid="${u.uid}" data-loc="${isBoard ? "board" : "bench"}">
      <div class="u-tier">T${op.tier} ＄${op.cost}</div>
      <div class="u-name">${esc(op.name)}</div>
      ${u.golden ? '<div class="u-gold">★</div>' : ""}
      <div class="u-bonds">${op.bonds.map(bn => `<i style="${bondStyle(bn)}"></i>`).join("")}</div>
    </div>`;
  }

  function renderAdvisor() {
    const plan = E.getPlan(run);
    const advice = E.getShopAdvice(run);
    const states = E.bondStates(run);
    const active = states.filter(s => s.active).length;
    const near = states.filter(s => s.near && !s.banned).length;
    const total = Math.max(1, run.gold || 0);
    const seg = (v, cls) => v > 0 ? `<div class="alloc-seg ${cls}" style="width:${Math.max(0, v / total * 100)}%"></div>` : "";
    const buys = advice.top.slice(0, 3);
    const buyHtml = buys.length ? buys.map(b => `<div class="buy-item">
        <div class="bi-score">${Math.round(b.score)}<span>分</span></div>
        <div class="bi-main"><div class="bi-name">${esc(b.name)} <span class="tag" style="--c:${tierColor(b.tier)}">T${b.tier}</span><span class="dim tiny">＄${b.cost}</span></div>
          <div class="bi-reasons">${esc(b.reasons.slice(0, 2).join("；") || "补齐场面/盟约")}</div>
          <div class="bi-tags">${b.tags.slice(0, 3).map(t => `<span class="tag ${t === "三连" || t === "激活" ? "amber" : t === "运营" ? "teal" : ""}">${esc(t)}</span>`).join("")}</div></div>
        <button class="btn sm ${b.affordable ? "primary" : "ghost"}" data-action="buy" data-index="${b.index}" ${b.affordable ? "" : "disabled"}>买</button>
      </div>`).join("") : `<div class="strategy-empty">商店为空。先在上方录入本回合刷到的干员。</div>`;
    const warnHtml = plan.warnings.length ? `<div class="warn-list">${plan.warnings.slice(0, 3).map(w => `<div class="warn-item">${esc(w)}</div>`).join("")}</div>` : "";
    const rewardHtml = run.pendingReward ? `<div class="warn-item" style="border-left-color:var(--amber);color:var(--amber2);margin-bottom:8px">晋级奖励待选：${run.pendingReward.tier}阶三选一 <button class="btn xs primary" data-action="open-reward" style="margin-left:auto">选择</button></div>` : "";
    const reasonHtml = plan.reasons.length ? `<div class="reason-list">${plan.reasons.slice(0, 4).map(r => `<div class="reason-item">${esc(r)}</div>`).join("")}</div>` : "";
    const upCost = E.getUpgradeCost(run);
    $("#advisorPanel").innerHTML = `<div class="advisor-hero">
        <div class="advisor-kicker"><span>LIVE ADVISOR</span><span>R${run.round} · ${esc(E.mode(run).name)}</span></div>
        <div class="advisor-headline">${run.dead ? "本局已结束" : run.finished ? "本局已通关" : `${esc(plan.headline)}`}</div>
        <div class="advisor-sub"><span>预算 <b>${run.gold}</b></span><span>升级 <b>${upCost == null ? "MAX" : upCost}</b></span><span>激活 <b>${active}</b></span><span>差1 <b>${near}</b></span><span>刷新命中 <b>${pct(plan.roll.hit)}%</b></span></div>
        <div class="alloc-bar">${seg(plan.alloc.level, "level")}${seg(plan.alloc.buy, "buy")}${seg(plan.alloc.roll, "roll")}${seg(plan.alloc.keep, "keep")}</div>
        <div class="alloc-legend"><span><i style="background:var(--teal)"></i>升级 ${plan.alloc.level}</span><span><i style="background:var(--amber)"></i>买牌 ${plan.alloc.buy}</span><span><i style="background:var(--blue)"></i>刷新 ${plan.alloc.roll}</span><span><i style="background:#3a4a56"></i>留存 ${plan.alloc.keep}</span></div>
      </div>
      <div class="advisor-body">
        ${rewardHtml}${warnHtml}${reasonHtml}
        <div class="tiny dim" style="letter-spacing:.1em;margin:2px 0 4px">优先购买</div>
        <div class="buy-list">${buyHtml}</div>
        <div class="advisor-actions">
          <button class="btn sm teal" data-action="levelup" ${upCost == null || run.gold < upCost ? "disabled" : ""}>升${run.level + 1}本 ${upCost == null ? "" : "-" + upCost}</button>
          <button class="btn sm ghost" data-action="refresh" ${run.gold < 1 && !run.freeRefresh ? "disabled" : ""}>刷新 -1</button>
          ${plan.planBuys.length ? `<button class="btn sm primary" data-action="buy-plan">一键买建议</button>` : ""}
        </div>
        <div class="mini-grid" style="margin-top:10px">
          <div class="mini-stat"><div class="k">商店最高分</div><div class="v">${advice.best ? Math.round(advice.best.score) : "—"}<small>${advice.best ? " / " + esc(advice.best.name) : ""}</small></div></div>
          <div class="mini-stat"><div class="k">刷新期望</div><div class="v">${pct(plan.roll.hit)}<small>% · ${plan.roll.wanted}目标</small></div></div>
          <div class="mini-stat"><div class="k">可三连</div><div class="v">${advice.triples.length}<small> 张</small></div></div>
          <div class="mini-stat"><div class="k">升级评分</div><div class="v">${plan.levelValue}<small> vs 买牌 ${plan.buyValue}</small></div></div>
        </div>
      </div>`;
  }

  function renderPlan() {
    const plan = E.getPlan(run);
    const rows = plan.next.map((r, i) => `<tr class="${i === 0 ? "now" : ""}"><td>R${r.round}</td><td>+${r.income}</td><td>${r.gold}</td><td>${r.upgradeCost == null ? "MAX" : r.upgradeCost}</td><td>${r.level}</td></tr>`).join("");
    $("#planPanel").innerHTML = `<div class="panel-head"><h2><i></i>资金规划</h2><div class="tools"><span class="tiny dim">未来3回合预估</span></div></div>
      <div class="panel-body">
        <table class="plan-table"><thead><tr><th>回合</th><th>收入</th><th>可用</th><th>升级费</th><th>本</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="dim">已到终局</td></tr>'}</tbody></table>
        <div class="plan-note">按“不升级”估算；若本回合升级，下一行升级费会重置。收入受老鲤/坎诺特等策略影响。${plan.carry ? "坎诺特：未花资金会保留。" : "非坎诺特：休整结束未花资金清零。"}</div>
        <div class="upgrade-cal"><span>校准本回合升级费</span><input class="input num" id="calCost" type="number" min="0" max="30" value="${plan.upCost == null ? 0 : plan.upCost}"><button class="btn xs ghost" data-action="calibrate">写入</button></div>
        <div class="plan-note">游戏内显示多少就填多少；工具会反推基础费，并按“每回合-1”继续预估。</div>
        <div style="display:flex;gap:6px;margin-top:8px"><button class="btn xs ghost" data-action="manual-spend">支出</button><button class="btn xs ghost" data-action="manual-gain">其他收入</button></div>
      </div>`;
  }

  function renderLog() {
    const logs = run.log.slice(0, 12).map(l => `<div class="log-row ${esc(l.type)}"><span class="r">R${l.round}</span><span class="t">${esc(l.text)}</span></div>`).join("");
    $("#logPanel").innerHTML = `<div class="panel-head"><h2><i></i>操作记录</h2><div class="tools"><span class="tiny dim">${run.log.length} 条</span></div></div>
      <div class="panel-body"><div class="log-list">${logs || '<div class="dim small">暂无记录</div>'}</div>
      <div class="log-actions"><button class="btn xs ghost" data-action="undo">↶ 撤销</button><button class="btn xs ghost" data-action="export">导出文本</button><button class="btn xs ghost" data-action="new-run">新开一局</button></div></div>`;
  }

  // ---------------- modals ----------------
  function openBanReminder() {
    const sum = E.banSummary(run);
    const s = E.strategy(run);
    const ops = sum.ops;
    openModal({
      title: "开局核对 · 本局禁用", wide: true,
      body: `<div class="ban-reminder-grid">
        <div class="ban-box"><h4>核心盟约 · ${sum.core.length}/${sum.modeLimit.core}</h4><div class="chips">${sum.core.map(n => `<span class="chip" style="${bondStyle(n)}">${esc(n)}</span>`).join("") || '<span class="chip">无记录</span>'}</div></div>
        <div class="ban-box"><h4>附加盟约 · ${sum.extra.length}/${sum.modeLimit.extra}</h4><div class="chips">${sum.extra.map(n => `<span class="chip" style="${bondStyle(n)}">${esc(n)}</span>`).join("") || '<span class="chip">无记录</span>'}</div></div>
      </div>
      <div class="reminder-line"><span>受影响干员</span><b>${ops.length} 名（不会进入调配池，推荐已排除）</b></div>
      <div class="ban-ops-list">${ops.map(esc).join("、") || "无"}</div>
      <div class="reminder-line" style="margin-top:10px"><span>本局策略</span><b>${s ? esc(s.name) + " · HP " + s.hp : "未预设（可进入后补选）"}</b></div>
      <div class="reminder-line"><span>起始状态</span><b>第${run.round}回合 · ${run.level}本 · 生命${run.hp} · 资金${run.gold}</b></div>
      <div class="setup-note" style="margin-top:12px;border-left-color:var(--amber);background:rgba(240,182,74,.05)">请确认以上与游戏内“战斗预览”一致。若不一致，点“修改禁用”先改；否则工具的资金/购牌建议会基于错误的池子。</div>`,
      footer: `<div class="left"><button class="btn ghost" data-action="open-bans">修改禁用</button><button class="btn ghost" data-action="open-strategy">更换策略</button></div><button class="btn primary" data-action="confirm-bans">已核对，开始记录</button>`,
    });
  }

  function openDerived() {
    const r = run || tempRun();
    const ops = E.bannedOperators(r);
    openModal({ title: "受影响干员（不会进调配池）", wide: true, body: `<div class="ban-ops-list" style="max-height:55vh">${ops.map(esc).join("、") || "无"}</div>`, footer: `<button class="btn ghost" data-action="close-modal">关闭</button>` });
  }

  function openOpBansEditor() {
    const all = DATA.operators;
    opBanDraft = draft.bans.ops.slice();
    const selected = new Set(opBanDraft);
    const body = `<div class="picker-tools"><input class="input" id="opBanSearch" autofocus placeholder="搜索干员名/别名/盟约，点选排除"><span class="tiny dim" style="align-self:center">已选 <b id="opBanCount">${selected.size}</b></span></div>
      <div class="picker-grid" id="opBanGrid">${all.map(o => `<div class="picker-op ${selected.has(o.name) ? "on" : ""}" data-action="toggle-op-ban" data-name="${esc(o.name)}" data-search="${esc(o.name + " " + o.aliases.join(" ") + " " + o.bonds.join(" "))}" style="${selected.has(o.name) ? "border-color:var(--red);background:rgba(226,100,100,.08)" : ""}">
        <div class="po-top"><span class="po-name">${esc(o.name)}</span><span class="po-meta">T${o.tier}</span></div><div class="po-bonds">${o.bonds.map(esc).join(" / ")}</div></div>`).join("")}</div>`;
    openModal({ title: "额外排除干员（未持有 / 不想玩）", wide: true, body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" data-action="apply-op-bans">应用</button>` });
    $("#opBanSearch").addEventListener("input", e => {
      const q = e.target.value.trim().toLowerCase();
      $("#opBanGrid").querySelectorAll(".picker-op").forEach(el => { el.style.display = !q || (el.dataset.search || "").toLowerCase().includes(q) ? "" : "none"; });
    });
  }

  function openShopPicker(index, mode, rewardTier) {
    pickerState = { index: index == null ? -1 : index, tier: "all", q: "", mode: mode || "shop", rewardTier: rewardTier || null };
    openModal({
      title: mode === "reward" ? `晋级奖励 · 选择 ${rewardTier} 阶干员` : "录入商店 / 干员图鉴", wide: true,
      body: `<div class="picker-tools"><input class="input" id="pickerSearch" autofocus placeholder="搜索：名字 / 别名 / 盟约（例如：炎、精准、叔叔）"><div class="tier-tabs" id="pickerTiers">${["all", 1, 2, 3, 4, 5, 6].map(t => `<button class="tier-tab ${t === "all" ? "on" : ""}" data-action="picker-tier" data-tier="${t}">${t === "all" ? "全部" : "T" + t}</button>`).join("")}</div></div>
        <div class="tiny dim" id="pickerCount" style="margin-bottom:8px"></div><div class="picker-grid" id="pickerGrid"></div>`,
      footer: `<button class="btn ghost" data-action="close-modal">关闭</button>`,
    });
    renderPickerGrid();
    $("#pickerSearch").addEventListener("input", e => { pickerState.q = e.target.value.trim().toLowerCase(); renderPickerGrid(); });
    $("#pickerSearch").addEventListener("keydown", e => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      const first = $("#pickerGrid .picker-op");
      if (first) first.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
  }
  function renderPickerGrid() {
    if (!pickerState) return;
    const st = pickerState;
    let list = E.availableOperators(run);
    if (st.mode === "reward" && st.rewardTier) list = list.filter(o => o.tier === st.rewardTier);
    if (st.tier !== "all") list = list.filter(o => o.tier === +st.tier);
    if (st.q) list = list.filter(o => {
      const hay = (o.name + " " + o.aliases.join(" ") + " " + o.bonds.join(" ")).toLowerCase();
      return hay.includes(st.q);
    });
    list.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name, "zh"));
    const grid = $("#pickerGrid");
    if (!grid) return;
    grid.innerHTML = list.map(o => `<div class="picker-op" data-action="pick-op" data-name="${esc(o.name)}" style="--tc:${tierColor(o.tier)}">
      <div class="po-top"><span class="po-name">${esc(o.name)}</span><span class="tier-badge" style="--tc:${tierColor(o.tier)}">T${o.tier}</span></div>
      <div class="po-bonds">${o.bonds.map(esc).join(" / ")}</div>
      <div class="po-meta"><span>＄${E.effectiveCost(run, o)}</span><span>${o.traitType || ""}</span></div>
    </div>`).join("");
    const count = $("#pickerCount");
    if (count) count.textContent = `${list.length} 名可选 · 点选即填入${st.index >= 0 ? `第${st.index + 1}格` : "空位"}`;
  }

  function openOpDetail(name, ctx) {
    const op = OP.get(name);
    if (!op) return;
    const sc = E.scoreOperator(run, name);
    const states = E.bondStateMap(run);
    const inShop = run.shop.findIndex(s => s && s.opId === name);
    const inBench = run.bench.find(u => u.opId === name);
    const inBoard = run.board.find(u => u.opId === name);
    const bonds = op.bonds.map(bn => { const st = states.get(bn); return `<span class="bond-dot ${st && st.active ? "on" : ""}" style="${bondStyle(bn)}">${esc(bn)} ${st ? st.count + "/" + st.need : ""}</span>`; }).join("");
    let actions = "";
    if (ctx && ctx.loc === "shop" && inShop >= 0) actions += `<button class="btn primary" data-action="buy" data-index="${inShop}">买入 ＄${E.effectiveCost(run, op)}</button>`;
    if (ctx && ctx.loc === "bench" && inBench) actions += `<button class="btn teal" data-action="deploy" data-uid="${inBench.uid}">上阵</button><button class="btn danger" data-action="sell" data-uid="${inBench.uid}">出售 +1</button>`;
    if (ctx && ctx.loc === "board" && inBoard) actions += `<button class="btn ghost" data-action="recall" data-uid="${inBoard.uid}">撤回整备区</button><button class="btn danger" data-action="sell" data-uid="${inBoard.uid}">出售 +1</button>`;
    if (!ctx) actions += `<button class="btn primary" data-action="put-shop" data-name="${esc(name)}">填入第一个商店空位</button>`;
    openModal({
      title: `干员 · ${op.name}`, narrow: true,
      body: `<div style="display:flex;gap:12px;align-items:flex-start;margin-bottom:10px">
        <div class="score ${sc.score >= 55 ? "hot" : sc.score >= 38 ? "good" : ""}" style="width:58px;height:58px"><b style="font-size:24px">${Math.round(sc.score)}</b><span>SCORE</span></div>
        <div style="flex:1"><div style="font-size:18px;font-weight:700">${esc(op.name)} <span class="tag" style="--c:${tierColor(op.tier)}">T${op.tier}</span></div><div class="tiny dim" style="margin-top:3px">费用 ＄${E.effectiveCost(run, op)} · 持有 ${sc.copies} 张 · ${esc(op.traitType || "")}${sc.willMerge ? " · 可三连" : ""}</div>
        <div style="margin-top:7px;display:flex;gap:4px;flex-wrap:wrap">${bonds}</div></div></div>
        <div class="strategy-current"><p style="white-space:pre-wrap">${esc(op.trait || "无特质数据")}</p></div>
        <div class="reason-list" style="margin-top:10px">${sc.reasons.map(r => `<div class="reason-item">${esc(r)}</div>`).join("") || '<div class="reason-item">暂无强联动，按费用/战力考虑</div>'}</div>`,
      footer: `${actions}<button class="btn ghost" data-action="close-modal" style="margin-left:auto">关闭</button>`,
    });
  }

  function openNextRound() {
    if (run.dead || run.finished) { toast("本局已结束", "warn"); return; }
    const m = E.mode(run);
    const strat = E.strategy(run);
    const carry = !!(strat && strat.flags && strat.flags.carryGold);
    const nextNo = run.round + 1;
    const income = E.incomeForRound(run, nextNo);
    const bonus = carry && run.gold >= 5 ? 1 : 0;
    let pending = (run.pendingGold || 0) + (run.pending_卡西米尔 || 0);
    const nextGold = (carry ? run.gold : 0) + bonus + income + pending;
    const upNext = run.level < (DATA.economy.maxLevel || 6) ? Math.max(0, (run.upgradeBase[run.level] != null ? run.upgradeBase[run.level] : m.upgradeCosts[run.level - 1]) - Math.max(0, nextNo - run.levelRound)) : null;
    openModal({
      title: `结束休整 · 进入第 ${nextNo} 回合`, narrow: true,
      body: `<div class="summary-grid" style="grid-template-columns:1fr 1fr">
        <div class="summary-card"><h4>当前</h4><div class="v">第${run.round}回合 · ${run.level}本</div><div class="sub">生命 ${run.hp} · 资金 ${run.gold}</div></div>
        <div class="summary-card"><h4>下回合</h4><div class="v">收入 +${income}${bonus ? ` · 坎诺特+${bonus}` : ""}</div><div class="sub">预计可用 ${nextGold}${carry ? "（保留）" : "（剩余清零）"} · 升级费 ${upNext == null ? "MAX" : upNext}</div></div>
      </div>
      ${!carry && run.gold > 0 ? `<div class="warn-item" style="margin:12px 0">还有 <b>${run.gold}</b> 资金未花：本局没有“资金保留”效果，进入战斗会清零。建议先花在升级/买牌/刷新上。</div>` : ""}
      ${carry ? `<div class="setup-note" style="margin:12px 0;border-left-color:var(--teal)">坎诺特：剩余 ${run.gold} 将保留${bonus ? "，并额外+1" : ""}。</div>` : ""}
      ${run.pendingReward ? `<div class="warn-item" style="margin:12px 0">还有一次 ${run.pendingReward.tier} 阶晋级奖励未选，进入下一回合会失效。建议先选择。</div>` : ""}
      <div class="setup-note" style="margin:12px 0">本回合漏怪数 / 目标生命损失（没有就填 0）：</div>
      <div style="display:flex;gap:7px;align-items:center;flex-wrap:wrap">
        <input class="input num" id="hpLossInput" type="number" min="0" max="99" value="0" style="width:90px">
        ${[0, 1, 2, 3, 5, 10].map(v => `<button class="btn xs ghost" data-action="hp-loss-quick" data-v="${v}">${v}</button>`).join("")}
      </div>
      <div class="tiny dim" style="margin-top:8px">提示：生命归零会结束本局；完美作战填0。</div>`,
      footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" data-action="do-next">确认进入第 ${nextNo} 回合</button>`,
    });
  }

  function openBansEditor() {
    const m = E.mode(run);
    const ex = new Set(m.excludeBonds || []);
    const cores = DATA.bonds.filter(b => b.kind === "core" && !ex.has(b.name));
    const extras = DATA.bonds.filter(b => b.kind === "extra" && b.bannable && !ex.has(b.name));
    liveBans = { core: run.bans.core.slice(), extra: run.bans.extra.slice() };
    const body = `<p class="hint" style="color:var(--muted);font-size:11px;line-height:1.7">修改后会立即重算受影响干员，并清掉商店里因此被禁的干员。目标盟约若被禁会自动移除。</p>
      <div class="ban-cols"><div class="ban-group"><h3>核心盟约 <em>${liveBans.core.length}/${m.banCore}</em></h3><div class="chips">${cores.map(b => `<button class="chip ${liveBans.core.includes(b.name) ? "on" : ""}" style="${bondStyle(b.name)}" data-action="live-ban" data-kind="core" data-name="${esc(b.name)}">${esc(b.name)}</button>`).join("")}</div></div>
      <div class="ban-group"><h3>附加盟约 <em>${liveBans.extra.length}/${m.banExtra}</em></h3><div class="chips">${extras.map(b => `<button class="chip ${liveBans.extra.includes(b.name) ? "on" : ""}" style="${bondStyle(b.name)}" data-action="live-ban" data-kind="extra" data-name="${esc(b.name)}">${esc(b.name)}</button>`).join("")}</div></div></div>
      <div class="tiny dim" style="margin-top:10px">上限：核心 ${m.banCore} · 附加 ${m.banExtra}。超出时请先取消一个。</div>`;
    openModal({ title: "修改本局禁用盟约", wide: true, body, footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" data-action="apply-live-bans">应用</button>` });
  }

  function openStrategyPicker() {
    const list = DATA.strategies;
    const body = `<div class="strat-tools"><input class="input" id="liveStratSearch" placeholder="搜索策略"><button class="btn sm ghost" data-action="set-live-strategy" data-name="">不预设</button></div>
      <div class="strategy-grid" style="max-height:56vh">${list.map(s => `<div class="strategy-card ${run.strategyId === s.name ? "on" : ""}" data-action="set-live-strategy" data-name="${esc(s.name)}" data-search="${esc(s.name + " " + s.tag + " " + s.short + " " + s.effect)}"><h4>${esc(s.name)}<span>HP ${s.hp}</span></h4><div class="st-tag">${esc(s.tag)}</div><div class="st-short">${esc(s.short)}</div></div>`).join("")}</div>`;
    openModal({ title: "选择/更换策略", wide: true, body, footer: `<button class="btn ghost" data-action="close-modal">关闭</button>` });
    $("#liveStratSearch").addEventListener("input", e => {
      const q = e.target.value.trim().toLowerCase();
      document.querySelectorAll("#modalRoot .strategy-card").forEach(el => { el.style.display = !q || (el.dataset.search || "").toLowerCase().includes(q) ? "" : "none"; });
    });
  }

  function openManualGold(kind) {
    manualKind = kind;
    const spend = kind === "spend";
    openModal({
      title: spend ? "记录其他支出（装备/刷新等）" : "记录其他收入（赏金/策略等）", narrow: true,
      body: `<div class="setup-note" style="margin-bottom:10px">${spend ? "工具不会读取游戏内装备购买；买了装备或发生其他支出时，在这里扣款，资金规划才准确。" : "击杀赏金、策略给钱等额外收入，在这里补记。"}</div>
        <label class="field"><span>金额</span><input class="input num" id="manualGoldInput" autofocus type="number" min="1" max="99" value="1" style="width:120px"></label>
        <div class="tiny dim" style="margin-top:8px">当前资金 ${run.gold} · 累计已花 ${run.spent}</div>`,
      footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn ${spend ? "primary" : "teal"}" data-action="apply-manual-gold">${spend ? "记录支出" : "记录收入"}</button>`,
    });
  }

  function openStatusEditor() {    openModal({
      title: "校正当前状态", narrow: true,
      body: `<div class="start-grid" style="grid-template-columns:1fr 1fr">
        <label class="field"><span>回合</span><input class="input num" id="liveRound" type="number" min="1" max="15" value="${run.round}"></label>
        <label class="field"><span>等级</span><input class="input num" id="liveLevel" type="number" min="1" max="${DATA.economy.maxLevel || 6}" value="${run.level}"></label>
        <label class="field"><span>生命</span><input class="input num" id="liveHp" type="number" min="0" max="99" value="${run.hp}"></label>
        <label class="field"><span>资金</span><input class="input num" id="liveGold" type="number" min="0" max="99" value="${run.gold}"></label>
      </div><div class="tiny dim" style="margin-top:10px">用于中途接管或录入错误校正。等级变化不会自动重置升级费，可在资金规划里校准。</div>`,
      footer: `<button class="btn ghost" data-action="close-modal">取消</button><button class="btn primary" data-action="apply-status">应用</button>`,
    });
  }

  function openMenu() {
    openModal({
      title: "菜单", narrow: true,
      body: `<div style="display:flex;flex-direction:column;gap:7px">
        <button class="btn ghost" data-action="edit-status">校正当前状态</button>
        <button class="btn ghost" data-action="open-bans">修改禁用盟约</button>
        <button class="btn ghost" data-action="open-strategy">更换策略</button>
        <button class="btn ghost" data-action="open-derived">查看受影响干员</button>
        <button class="btn ghost" data-action="export">导出对局文本</button>
        <button class="btn ghost" data-action="help">使用说明 / 快捷键</button>
        <button class="btn danger" data-action="new-run">新开一局</button>
      </div>`,
      footer: `<button class="btn ghost" data-action="close-modal">关闭</button>`,
    });
  }

  function openEnd() {
    const m = E.mode(run);
    const s = E.strategy(run);
    const ops = E.bannedOperators(run);
    openModal({
      title: run.dead ? "本局结束" : "本局通关", narrow: true,
      body: `<div class="summary-grid" style="grid-template-columns:1fr 1fr">
        <div class="summary-card"><h4>战绩</h4><div class="v">第${run.round}回合 · ${run.level}本</div><div class="sub">${esc(m.name)} · 生命 ${run.hp} · 累计花费 ${run.spent}</div></div>
        <div class="summary-card"><h4>禁用</h4><div class="v">${run.bans.core.length + run.bans.extra.length} 盟约</div><div class="sub">排除 ${ops.length} 名干员${s ? ` · 策略 ${esc(s.name)}` : ""}</div></div>
      </div>
      <div class="setup-note" style="margin-top:12px">可以导出本局文本复盘，或直接新开一局。数据已自动保存。</div>`,
      footer: `<button class="btn ghost" data-action="export">导出文本</button><button class="btn primary" data-action="new-run">新开一局</button>`,
    });
  }

  function openHelp() {
    const tips = DATA.tips.map(t => `<div class="tip-row">${esc(t)}</div>`).join("");
    openModal({
      title: "使用说明 · 数据与快捷键", wide: true,
      body: `<div class="help-grid">
        <div><h4>怎么用（30秒）</h4><ul>
          <li>开局选模式 + 禁用盟约；工具自动排除受影响干员。</li>
          <li>策略由你选；工具只提醒指令/解锁/回合事件。</li>
          <li>实时识别：用“启动-实时识别.bat”；游戏前台时自动读商店；右上角 ◉ 看状态/区域。</li>
          <li>手动模式：在商店面板输入刷到的干员，看右侧建议。</li>
          <li>买牌/上阵后，盟约面板会实时算激活与差1。</li>
          <li>结束休整前点“下一回合”，填漏怪数。</li>
          <li>浮窗按钮可把建议放到置顶小窗（Chrome/Edge）。</li>
        </ul>
        <h4 style="margin-top:14px">快捷键</h4><ul>
          <li><span class="kbd">/</span> 聚焦快速录入 · <span class="kbd">1-5</span> 买对应商店位</li>
          <li><span class="kbd">R</span> 刷新 · <span class="kbd">L</span> 升级 · <span class="kbd">N</span> 下一回合</li>
          <li><span class="kbd">Ctrl+Z</span> 撤销 · <span class="kbd">P</span> 浮窗 · <span class="kbd">?</span> 帮助</li>
        </ul></div>
        <div><h4>重要口径</h4><ul>
          <li>非官方工具；不读取游戏内存，不自动操作游戏。</li>
          <li>资金默认按 min(3+回合,12) 发放，升级费默认社区解包口径；可在资金规划里校准。</li>
          <li>盟约只计战场不同名干员；远见/奇迹/投资人整备区也计数。</li>
          <li>当前规程常规模式通常 5 核心 + 5 附加禁用；个人模拟核心分两组，未选组=5个核心禁用。</li>
          <li>标准模拟不出现阿戈尔/卡西米尔/灵巧/奇迹/投资人/突袭/独行/绝技。</li>
          <li>3名同名自动晋级；第3张不入手，并给高1阶三选一。</li>
          <li>“建议”是启发式评分，不保证最优；请结合对位/出怪/血量。</li>
        </ul>
        <h4 style="margin-top:14px">数据来源</h4><ul>
          <li>PRTS wiki：卫戍协议·规程 / 盟约 / 策略 / 帮助</li>
          <li>ak-sweep：干员-盟约-特质数据（MIT）</li>
          <li>Stronghold-Protocol 研究文档：经济/池子口径参考</li>
        </ul></div>
      </div>
      <h4 style="margin:14px 0 5px;font-size:10px;letter-spacing:.12em;color:var(--amber)">速查贴士</h4><div class="tips-list">${tips}</div>`,
      footer: `<button class="btn ghost" data-action="close-modal">关闭</button>`,
    });
  }

  // ---------------- pip ----------------
  const PIP_CSS = `*{box-sizing:border-box}body{margin:0;background:#0a1015;color:#e3ebf1;font-family:"Microsoft YaHei UI","Noto Sans SC",sans-serif}.pip{width:100%;min-height:100vh}.pip-top{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:rgba(240,182,74,.08);border-bottom:1px solid #24323c;font-family:Consolas,monospace;font-size:10px;letter-spacing:.08em;color:#f0b64a}.pip-top span{color:#8193a1}.pip-main{padding:10px}.pip-gold{font-family:Consolas,monospace;font-size:30px;color:#ffd27a;line-height:1}.pip-gold small{font-size:10px;color:#8193a1;margin-left:4px}.pip-sub{display:flex;gap:10px;font-size:9px;color:#8193a1;margin-top:5px;font-family:Consolas,monospace}.pip-next{margin:9px 0;padding:8px;border-left:2px solid #4fd6c0;background:rgba(79,214,192,.06);font-size:12px;line-height:1.5;color:#dff8f2}.pip-buys{display:flex;flex-direction:column;gap:4px}.pip-buy{display:flex;gap:7px;align-items:center;padding:5px 6px;border:1px solid #24323c;background:#0d151b;font-size:11px}.pip-buy b{font-family:Consolas,monospace;color:#f0b64a}.pip-buy .bn{font-weight:700;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.pip-buy .bs{font-family:Consolas,monospace;font-size:9px;color:#8193a1}.pip-warn{margin-top:8px;font-size:9px;color:#e6b6a6;border-top:1px dashed #314450;padding-top:6px;line-height:1.5}.pip-ban{font-size:9px;color:#8193a1;margin-top:6px;line-height:1.5}.pip-foot{margin-top:9px;font-size:8px;color:#5a6b78;text-align:center;letter-spacing:.06em}`;
  function openPip() {
    if (!("documentPictureInPicture" in window)) {
      toggleFocusMode();
      toast("当前浏览器不支持置顶浮窗，已切换“专注模式”：隐藏左栏/记录，放大建议", "warn", 4200);
      return;
    }
    if (pipWindow) { try { pipWindow.close(); } catch (e) {} pipWindow = null; renderPip(); toast("浮窗已关闭"); return; }
    window.documentPictureInPicture.requestWindow({ width: 360, height: 560 }).then(w => {
      pipWindow = w;
      const style = w.document.createElement("style");
      style.textContent = PIP_CSS;
      w.document.head.appendChild(style);
      w.document.title = "卫戍协议 · 浮窗";
      w.addEventListener("pagehide", () => { pipWindow = null; });
      renderPip();
      toast("浮窗已开启：可拖到游戏窗口旁边", "ok", 3200);
    }).catch(e => {
      toggleFocusMode();
      toast("浮窗开启失败，已切换专注模式：" + e.message, "warn", 4200);
    });
  }
  function toggleFocusMode() {
    const on = document.body.classList.toggle("focus-mode");
    if (on) $("#advisorPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function renderPip() {
    if (!pipWindow) return;
    const plan = E.getPlan(run);
    const advice = E.getShopAdvice(run);
    const s = E.strategy(run);
    const sum = E.banSummary(run);
    const buys = advice.top.slice(0, 3).map(b => `<div class="pip-buy"><b>${Math.round(b.score)}</b><span class="bn">${esc(b.name)}</span><span class="bs">T${b.tier} · ${b.cost}</span></div>`).join("");
    pipWindow.document.body.innerHTML = `<div class="pip"><div class="pip-top"><span>R${run.round} · ${esc(E.mode(run).name)}</span><span>HP ${run.hp} · ${run.level}本</span></div>
      <div class="pip-main"><div class="pip-gold">${run.gold}<small>资金</small></div>
      <div class="pip-sub"><span>升级 ${E.getUpgradeCost(run) ?? "MAX"}</span><span>激活 ${E.bondStates(run).filter(x => x.active).length}</span><span>命中 ${pct(plan.roll.hit)}%</span></div>
      <div class="pip-next">${run.dead ? "本局结束" : run.finished ? "已通关" : esc(plan.headline)}</div>
      <div class="pip-buys">${buys || '<div class="pip-buy">商店为空</div>'}</div>
      <div class="pip-warn">${plan.warnings[0] ? esc(plan.warnings[0]) : "按右侧建议操作"}</div>
      <div class="pip-ban">禁用 ${sum.core.length + sum.extra.length} 盟约 · 排除 ${sum.opCount} 干员${s ? " · 策略 " + esc(s.name) : ""}</div>
      <div class="pip-foot">S.W.E.E.P. TACTICAL CONSOLE</div></div></div>`;
  }

  // ---------------- quick input ----------------
  function quickSearch(q) {
    q = (q || "").trim().toLowerCase();
    if (!q) return [];
    return E.availableOperators(run).filter(o => {
      const hay = (o.name + " " + o.aliases.join(" ") + " " + o.bonds.join(" ")).toLowerCase();
      return hay.includes(q);
    }).sort((a, b) => {
      const an = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bn = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return an - bn || a.tier - b.tier || a.name.localeCompare(b.name, "zh");
    }).slice(0, 8);
  }
  function showQuickResults(q) {
    quickMatches = quickSearch(q);
    quickCursor = quickMatches.length ? 0 : -1;
    const box = $("#quickResults");
    if (!box) return;
    box.innerHTML = quickMatches.map((o, i) => `<div class="quick-item ${i === quickCursor ? "on" : ""}" data-action="quick-pick" data-name="${esc(o.name)}" style="--tc:${tierColor(o.tier)}"><span class="qi-tier">T${o.tier}</span><span class="qi-name">${esc(o.name)}</span><span class="qi-bonds">${o.bonds.map(esc).join(" / ")}</span><span class="qi-cost">＄${E.effectiveCost(run, o)}</span></div>`).join("");
  }
  function hideQuickResults() { const b = $("#quickResults"); if (b) b.innerHTML = ""; quickMatches = []; quickCursor = -1; }
  function quickPick(name) {
    const empty = run.shop.findIndex(s => !s || !s.opId);
    if (empty < 0) { toast("商店已满：点击格子“换”来替换", "warn"); return; }
    pushUndo();
    const res = E.setShopSlot(run, empty, name);
    if (!res.ok) { toast(res.msg, "err"); return; }
    recentOps = [name, ...recentOps.filter(n => n !== name)].slice(0, 10);
    focusQuickAfterRender = true;
    renderAll();
    setTimeout(() => { const q = $("#quickInput"); if (q) { q.value = ""; hideQuickResults(); } }, 0);
  }
  function quickPickMany(text) {
    const tokens = String(text || "").split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean);
    if (!tokens.length) return;
    const names = [];
    for (const t of tokens) {
      const exact = E.availableOperators(run).find(o => o.name === t);
      if (exact) { names.push(exact.name); continue; }
      const found = quickSearch(t)[0];
      if (found) names.push(found.name);
    }
    if (!names.length) { toast("没有匹配到可录入的干员", "warn"); return; }
    let added = 0;
    pushUndo();
    for (const n of names) {
      const empty = run.shop.findIndex(s => !s || !s.opId);
      if (empty < 0) break;
      if (E.setShopSlot(run, empty, n).ok) added++;
    }
    focusQuickAfterRender = true;
    renderAll();
    setTimeout(() => { const q = $("#quickInput"); if (q) { q.value = ""; hideQuickResults(); } }, 0);
    toast(`批量录入 ${added} 张${added < names.length ? `（${names.length - added} 张未填入：格子不够/无效）` : ""}`, added ? "ok" : "warn");
  }

  // ---------------- actions ----------------
  function handleAction(action, el) {
    const ds = el.dataset;
    switch (action) {
      // setup
      case "step-next": draft.step = clamp(draft.step + 1, 1, 3); saveDraft(); renderSetup(false); break;
      case "step-back": draft.step = clamp(draft.step - 1, 1, 3); saveDraft(); renderSetup(false); break;
      case "select-mode": {
        draft.modeId = ds.mode; const m = DATA.economy.modes[ds.mode];
        const ex = new Set(m.excludeBonds || []);
        draft.bans.core = draft.bans.core.filter(n => !ex.has(n)).slice(0, m.banCore);
        draft.bans.extra = draft.bans.extra.filter(n => !ex.has(n)).slice(0, m.banExtra);
        if (draft.round > m.boss) draft.round = 1;
        draft.gold = E.incomeForRound(tempRun(), draft.round);
        saveDraft(); renderSetup(); break;
      }
      case "toggle-ban": {
        const kind = ds.kind, name = ds.name; const m = DATA.economy.modes[draft.modeId];
        const limit = kind === "core" ? m.banCore : m.banExtra;
        const arr = draft.bans[kind];
        const i = arr.indexOf(name);
        if (i >= 0) arr.splice(i, 1);
        else if (arr.length >= limit) { toast(`最多禁用 ${limit} 个${kind === "core" ? "核心" : "附加"}盟约`, "warn"); return; }
        else arr.push(name);
        if (kind === "core" && i < 0) draft.targets.core = draft.targets.core.filter(n => n !== name);
        if (kind === "extra" && i < 0) draft.targets.extra = draft.targets.extra.filter(n => n !== name);
        saveDraft(); renderSetup(); break;
      }
      case "clear-bans": draft.bans = { core: [], extra: [], ops: [] }; draft.targets = { core: [], extra: [] }; saveDraft(); renderSetup(); break;
      case "select-strategy": {
        const name = ds.name || "";
        draft.strategyId = name;
        if (name && STRAT.get(name)) draft.hp = STRAT.get(name).hp;
        else if (!name) draft.hp = 28;
        draft.gold = E.incomeForRound(tempRun(), draft.round);
        saveDraft(); renderSetup(); break;
      }
      case "select-playstyle": draft.playstyle = ds.id; saveDraft(); renderSetup(); break;
      case "toggle-target-core": {
        const name = ds.name; const arr = draft.targets.core;
        const i = arr.indexOf(name);
        if (i >= 0) arr.splice(i, 1);
        else if (arr.length >= 2) { toast("主盟约最多选 2 个", "warn"); return; }
        else arr.push(name);
        draft.targets.extra = draft.targets.extra.filter(n => {
          const t = tempRun(); return E.recommendTargets(t, arr[0]).some(x => x.name === n);
        });
        saveDraft(); renderSetup(); break;
      }
      case "toggle-target-extra": {
        const name = ds.name; const arr = draft.targets.extra;
        const i = arr.indexOf(name);
        if (i >= 0) arr.splice(i, 1);
        else if (arr.length >= 3) { toast("副盟约最多选 3 个", "warn"); return; }
        else arr.push(name);
        saveDraft(); renderSetup(); break;
      }
      case "apply-recommended": {
        const t = tempRun(); const recs = E.recommendCores(t);
        draft.targets.core = recs.slice(0, 2).map(r => r.name);
        const extras = draft.targets.core[0] ? E.recommendTargets(t, draft.targets.core[0]) : [];
        draft.targets.extra = extras.slice(0, 2).map(x => x.name);
        saveDraft(); renderSetup(); break;
      }
      case "clear-targets": draft.targets = { core: [], extra: [] }; saveDraft(); renderSetup(); break;
      case "fill-income": draft.gold = E.incomeForRound(tempRun(), draft.round); saveDraft(); renderSetup(); break;
      case "quick-start": draft.step = 3; saveDraft(); renderSetup(false); break;
      case "start-run": startRun(); break;
      case "load-demo": loadDemo(); break;
      case "open-derived": openDerived(); break;
      case "open-op-bans": openOpBansEditor(); break;
      case "toggle-op-ban": {
        if (!opBanDraft) opBanDraft = draft.bans.ops.slice();
        const n = ds.name; const arr = opBanDraft; const i = arr.indexOf(n);
        if (i >= 0) arr.splice(i, 1); else arr.push(n);
        const card = el; if (card) { card.classList.toggle("on", arr.includes(n)); card.style.borderColor = arr.includes(n) ? "var(--red)" : ""; card.style.background = arr.includes(n) ? "rgba(226,100,100,.08)" : ""; }
        const c = $("#opBanCount"); if (c) c.textContent = arr.length;
        break;
      }
      case "apply-op-bans": {
        if (opBanDraft) draft.bans.ops = opBanDraft.slice();
        saveDraft(); closeModal(); renderSetup(); toast("已更新额外排除干员"); break;
      }
      case "discard-run": savedRun = null; try { localStorage.removeItem(SAVE_KEY); } catch (e) {} renderSetup(); break;
      case "continue-run": if (savedRun) { run = normalizeRun(savedRun); showGame(); renderAll(); if (!run.confirmedBans) openBanReminder(); } break;

      // game
      case "next-round": openNextRound(); break;
      case "do-next": {
        const input = $("#hpLossInput"); const loss = clamp(parseInt(input ? input.value : 0, 10) || 0, 0, 99);
        pushUndo();
        const res = E.nextRound(run, { hpLoss: loss });
        closeModal(); saveRun(); renderAll();
        if (res.dead) { setTimeout(() => openEnd(), 200); }
        else if (res.finished) { toast("已通关！", "ok", 4000); setTimeout(() => openEnd(), 300); }
        else toast(`第 ${run.round} 回合 · 资金 ${run.gold}`, "ok");
        break;
      }
      case "hp-loss-quick": { const i = $("#hpLossInput"); if (i) i.value = ds.v; break; }
      case "open-reward": {
        if (!run.pendingReward) { toast("没有待选奖励", "warn"); break; }
        openShopPicker(-1, "reward", run.pendingReward.tier);
        break;
      }
      case "buy": {
        pushUndo();
        const res = E.buySlot(run, +ds.index);
        if (!res.ok) { toast(res.msg, "err"); break; }
        closeModal();
        if (res.merged) {
          toast(`${res.name} 三连晋级！选择 ${res.rewardTier} 阶奖励`, "ok", 3200);
          renderAll();
          setTimeout(() => openShopPicker(-1, "reward", res.rewardTier), 180);
        } else {
          toast(`买入 ${res.name}（-${res.cost}）`);
          renderAll();
        }
        break;
      }
      case "buy-plan": {
        const plan = E.getPlan(run);
        if (!plan.planBuys.length) { toast("当前没有可执行买牌", "warn"); break; }
        const names = plan.planBuys.map(b => `${b.name}（${b.cost}）`).join("、");
        confirmModal("执行购买建议", `将依次尝试买入：${esc(names)}。<br>资金不足或整备区满时会跳过/停止。`, () => {
          pushUndo(); let bought = 0;
          for (const b of plan.planBuys) {
            const idx = run.shop.findIndex(s => s && s.opId === b.name);
            if (idx < 0) continue;
            const res = E.buySlot(run, idx);
            if (res.ok) { bought++; if (res.merged) { toast(`${res.name} 三连！`, "ok"); break; } }
          }
          closeModal(); renderAll(); toast(`已买入 ${bought} 张`, bought ? "ok" : "warn");
        }, "执行", false);
        break;
      }
      case "slot-pick": openShopPicker(+ds.index); break;
      case "open-shop-picker": {
        const empty = run.shop.findIndex(s => !s || !s.opId);
        openShopPicker(empty >= 0 ? empty : 0);
        break;
      }
      case "slot-clear": pushUndo(); E.setShopSlot(run, +ds.index, null); renderAll(); break;
      case "freeze": E.toggleFreeze(run, +ds.index); saveRun(); renderShop(); break;
      case "clear-shop": confirmModal("清空商店", "只清空工具里的录入，不会影响游戏。", () => { pushUndo(); E.clearShop(run); closeModal(); renderAll(); }, "清空", true); break;
      case "refresh": {
        pushUndo(); const res = E.refresh(run);
        if (!res.ok) { toast(res.msg, "err"); break; }
        toast(res.cost ? `已刷新（-${res.cost}），请录入新牌` : "已使用免费刷新，请录入新牌");
        focusQuickAfterRender = true; renderAll();
        setTimeout(() => { const q = $("#quickInput"); if (q) q.focus(); }, 0);
        break;
      }
      case "levelup": {
        pushUndo(); const res = E.levelUp(run);
        if (!res.ok) { toast(res.msg, "err"); break; }
        toast(`升级到 ${res.level} 本（-${res.cost}）`, "ok");
        renderAll(); break;
      }
      case "unit-menu": {
        const uid = ds.uid; const u = run.board.concat(run.bench).find(x => x.uid === uid);
        if (u) openOpDetail(u.opId, { loc: run.board.includes(u) ? "board" : "bench", uid });
        break;
      }
      case "open-shop-op": {
        const s = run.shop[+ds.index]; if (s && s.opId) openOpDetail(s.opId, { loc: "shop", index: +ds.index });
        break;
      }
      case "deploy": {
        pushUndo(); const res = E.deployFromBench(run, ds.uid);
        if (!res.ok) toast(res.msg, "err"); else { toast("已上阵"); closeModal(); renderAll(); }
        break;
      }
      case "recall": {
        pushUndo(); const res = E.recallToBench(run, ds.uid);
        if (!res.ok) toast(res.msg, "err"); else { toast("已撤回"); closeModal(); renderAll(); }
        break;
      }
      case "sell": {
        pushUndo(); const res = E.sellUnit(run, ds.uid);
        if (!res.ok) toast(res.msg, "err"); else { toast(`出售 ${res.name}（+${res.price}）`); closeModal(); renderAll(); }
        break;
      }
      case "auto-deploy": {
        const advice = E.getBenchAdvice(run).filter(a => run.board.length < DATA.economy.board);
        if (!advice.length) { toast("没有能通过上阵激活盟约的整备区干员", "warn"); break; }
        pushUndo(); let n = 0;
        for (const a of advice) { const res = E.deployFromBench(run, a.unit.uid); if (res.ok) n++; }
        toast(`已按建议上阵 ${n} 名`); renderAll(); break;
      }
      case "quick-pick": quickPick(ds.name); break;
      case "put-shop": {
        const empty = run.shop.findIndex(s => !s || !s.opId);
        if (empty < 0) { toast("商店已满", "warn"); break; }
        pushUndo(); E.setShopSlot(run, empty, ds.name); closeModal(); renderAll(); toast("已填入商店"); break;
      }
      case "open-op": openOpDetail(ds.name); break;
      case "bond-row": { const n = ds.name; if (openBonds.has(n)) openBonds.delete(n); else openBonds.add(n); renderBondPanel(); break; }
      case "bond-filter": bondFilter = ds.v; renderBondPanel(); break;
      case "layer": {
        pushUndo(); const n = ds.name; const delta = +ds.delta;
        if (delta === 0) E.setLayer(run, n, 0); else E.addLayer(run, n, delta);
        renderAll(); break;
      }
      case "toggle-event": {
        E.toggleEvent(run, ds.key); saveRun(); renderStrategyPanel(); break;
      }
      case "use-command": {
        const s = E.strategy(run); if (!s || !s.command) break;
        const st = E.commandState(run, s.command.name);
        if (!st || !st.canUse) { toast("指令当前不可用", "warn"); break; }
        confirmModal("记录指令使用", `在游戏内执行【${esc(s.command.name)}】${s.command.cost ? `，消耗 ${s.command.cost} 资金` : ""}。<br>执行后点确认，工具会扣除资金/次数并记录。`, () => {
          pushUndo(); const res = E.useCommand(run, s.command.name);
          closeModal(); if (!res.ok) toast(res.msg, "err"); else { toast(`已记录【${s.command.name}】${res.extra || ""}`); renderAll(); }
        }, "已执行", false);
        break;
      }
      case "strategy-detail": {
        const s = E.strategy(run);
        if (!s) break;
        openModal({ title: `策略 · ${s.name}`, narrow: true, body: `<div class="strategy-current"><h3>${esc(s.name)} <span class="hp">HP ${s.hp}</span></h3><div class="s-tag">${esc(s.tag)}</div><p style="white-space:pre-wrap;font-size:11px;line-height:1.7">${esc(s.effect)}</p>${s.command ? `<div class="command-box"><h4>${esc(s.command.name)}</h4><div class="command-meta"><span>消耗 <b>${s.command.cost}</b></span><span>次数 <b>${esc(s.command.uses)}</b></span></div></div>` : ""}</div>`, footer: `<button class="btn ghost" data-action="close-modal">关闭</button>` });
        break;
      }
      case "calibrate": {
        const v = parseInt($("#calCost") ? $("#calCost").value : 0, 10);
        if (isNaN(v)) { toast("请输入数字", "err"); break; }
        pushUndo(); E.calibrateUpgradeCost(run, v); renderAll(); toast("已校准升级费"); break;
      }
      case "export": {
        const txt = E.exportText(run);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(() => toast("对局文本已复制"), () => showExportText(txt));
        } else showExportText(txt);
        break;
      }
      case "undo": undo(); break;
      case "pip": openPip(); break;
      case "ocr-panel": openOcrPanel(); break;
      case "ocr-retry": (async () => { await probeOcr(true); openOcrPanel(); })(); break;
      case "ocr-refresh": openOcrPanel(); break;
      case "ocr-auto": {
        ocr.auto = !ocr.auto;
        try { localStorage.setItem(OCR_AUTO_KEY, ocr.auto ? "1" : "0"); } catch (e) {}
        el.checked = ocr.auto;
        if (ocr.auto && ocr.status) applyOcrSnapshot(ocr.status, true);
        toast(ocr.auto ? "已开启 OCR 自动录入" : "已关闭 OCR 自动录入", ocr.auto ? "ok" : "warn");
        break;
      }
      case "ocr-apply": {
        if (ocr.status) applyOcrSnapshot(ocr.status, true);
        else toast("还没有识别结果", "warn");
        break;
      }
      case "ocr-scan": {
        (async () => {
          try {
            const data = await ocrFetch("/api/scan");
            ocr.status = data;
            if (data && data.paused) toast("请先切回游戏：识别只在游戏处于前台时工作", "warn", 3600);
            else if (data && data.cards && data.cards.length) {
              if (data.cards.length < 3) toast("识别到 " + data.cards.length + " 张，建议手动确认", "warn");
              applyOcrSnapshot(data, true);
            } else toast("没有识别到商店干员，请确认在休整期且识别区域正确", "warn", 3600);
            openOcrPanel();
          } catch (e) { toast("识别失败：" + e.message, "err"); }
        })();
        break;
      }
      case "ocr-save-region": {
        (async () => {
          const num = id => { const n = parseFloat(document.getElementById(id) ? document.getElementById(id).value : "0"); return isNaN(n) ? 0 : n; };
          const region = { left: num("ocrL") / 100, top: num("ocrT") / 100, width: num("ocrW") / 100, height: num("ocrH") / 100 };
          try {
            const res = await ocrFetch("/api/region", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(region) });
            if (!res.ok) throw new Error(res.error || "保存失败");
            if (ocr.status) ocr.status.region = res.region;
            toast("识别区域已保存，切回游戏后生效", "ok");
            openOcrPanel();
          } catch (e) { toast("保存失败：" + e.message, "err"); }
        })();
        break;
      }
      case "ocr-stop": {
        (async () => {
          try { await ocrFetch("/api/quit"); } catch (e) {}
          ocr.available = false;
          if (ocr.poll) { clearInterval(ocr.poll); ocr.poll = null; }
          closeModal(); renderOcrChip(); toast("实时识别助手已停止", "warn");
        })();
        break;
      }
      case "help": openHelp(); break;
      case "menu": openMenu(); break;
      case "open-bans": openBansEditor(); break;
      case "open-strategy": openStrategyPicker(); break;
      case "manual-spend": openManualGold("spend"); break;
      case "manual-gain": openManualGold("gain"); break;
      case "apply-manual-gold": {
        const n = clamp(parseInt($("#manualGoldInput") ? $("#manualGoldInput").value : 0, 10) || 0, 1, 99);
        if (n <= 0) { toast("请输入有效金额", "warn"); break; }
        pushUndo();
        if (manualKind === "spend") {
          const actual = Math.min(n, run.gold);
          run.gold -= actual; run.spent += actual;
          E.log(run, "manual", `手动记录支出 ${actual}${actual < n ? `（资金不足，按${actual}计）` : ""}`);
          toast(`已记录支出 ${actual}`);
        } else {
          run.gold += n;
          E.log(run, "manual", `手动记录收入 ${n}`);
          toast(`已记录收入 ${n}`);
        }
        closeModal(); renderAll(); break;
      }
      case "edit-status": openStatusEditor(); break;
      case "apply-status": {
        const rd = clamp(parseInt($("#liveRound").value, 10) || run.round, 1, 15);
        const lv = clamp(parseInt($("#liveLevel").value, 10) || run.level, 1, DATA.economy.maxLevel || 6);
        const hp = clamp(parseInt($("#liveHp").value, 10) || 0, 0, 99);
        const gd = clamp(parseInt($("#liveGold").value, 10) || 0, 0, 99);
        pushUndo(); run.round = rd; run.level = lv; run.hp = hp; run.gold = gd; run.levelRound = Math.min(run.levelRound || 1, rd);
        closeModal(); renderAll(); toast("状态已校正"); break;
      }
      case "live-ban": {
        if (!liveBans) liveBans = { core: run.bans.core.slice(), extra: run.bans.extra.slice() };
        const kind = ds.kind, name = ds.name; const arr = kind === "core" ? liveBans.core : liveBans.extra;
        const m = E.mode(run); const limit = kind === "core" ? m.banCore : m.banExtra;
        const i = arr.indexOf(name);
        if (i >= 0) arr.splice(i, 1);
        else if (arr.length >= limit) { toast(`最多 ${limit} 个`, "warn"); return; }
        else arr.push(name);
        el.classList.toggle("on", arr.includes(name));
        const group = el.closest(".ban-group");
        const em = group && group.querySelector("h3 em");
        if (em) em.textContent = `${arr.length}/${limit}`;
        break;
      }
      case "apply-live-bans": {
        if (!liveBans) break;
        const bans = { core: liveBans.core.slice(), extra: liveBans.extra.slice(), ops: run.bans.ops.slice() };
        pushUndo();
        E.setBans(run, bans);
        run.targets.core = run.targets.core.filter(n => !run.bans.core.includes(n));
        run.targets.extra = run.targets.extra.filter(n => !run.bans.extra.includes(n));
        run.shop = run.shop.map(s => s && s.opId && E.isOpBanned(run, s.opId) ? null : s);
        closeModal(); renderAll(); toast("禁用已更新，商店中受影响的干员已清掉");
        if (!run.confirmedBans) setTimeout(openBanReminder, 220);
        break;
      }
      case "set-live-strategy": {
        const name = ds.name || "";
        if (name && !STRAT.has(name)) break;
        pushUndo(); run.strategyId = name; run.commandRoundUses = {}; run.commandUses = {}; run.commandCooldowns = {};
        if (run.round === 1 && !run.spent) run.hp = name ? STRAT.get(name).hp : 28;
        closeModal(); renderAll(); toast(name ? `策略已设为 ${name}` : "已取消策略");
        if (!run.confirmedBans) setTimeout(openBanReminder, 220);
        break;
      }
      case "confirm-bans": {
        run.confirmedBans = true; run.banConfirmedAt = Date.now(); saveRun(); closeModal(); renderAll();
        focusQuickAfterRender = true; setTimeout(() => { const q = $("#quickInput"); if (q) q.focus(); }, 0);
        break;
      }
      case "confirm-yes": if (confirmCb) { const cb = confirmCb; confirmCb = null; cb(); } break;
      case "close-modal": closeModal(); break;
      case "modal-overlay": if (el === document.querySelector(".modal-overlay")) closeModal(); break;
      case "picker-tier": {
        if (!pickerState) break;
        pickerState.tier = ds.tier;
        document.querySelectorAll("#pickerTiers .tier-tab").forEach(b => b.classList.toggle("on", b.dataset.tier === ds.tier));
        renderPickerGrid(); break;
      }
      case "pick-op": {
        if (!pickerState) break;
        const name = ds.name;
        if (pickerState.mode === "reward") {
          const res = E.takeReward(run, name);
          if (!res.ok) { toast(res.msg, "err"); break; }
          closeModal(); renderAll(); toast(`晋级奖励：${name}`, "ok"); break;
        }
        const idx = pickerState.index >= 0 ? pickerState.index : run.shop.findIndex(s => !s || !s.opId);
        if (idx < 0) { toast("商店已满", "warn"); break; }
        pushUndo(); const res = E.setShopSlot(run, idx, name);
        if (!res.ok) { toast(res.msg, "err"); break; }
        closeModal(); focusQuickAfterRender = true; renderAll(); break;
      }
      case "scroll-advisor": $("#advisorPanel").scrollIntoView({ behavior: "smooth", block: "start" }); break;
      case "scroll-shop": $("#shopPanel").scrollIntoView({ behavior: "smooth", block: "start" }); break;
      case "scroll-bonds": $("#bondPanel").scrollIntoView({ behavior: "smooth", block: "start" }); break;
      case "new-run": {
        confirmModal("新开一局", "当前对局会被清除（建议先导出文本）。确定？", () => {
          try { localStorage.removeItem(SAVE_KEY); } catch (e) {}
          run = null; savedRun = null; undoStack = []; closeModal();
          draft = defaultDraft(); saveDraft(); showSetup();
        }, "新开一局", true);
        break;
      }
      default: break;
    }
  }

  // ---------------- events ----------------
  function onClick(e) {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    const action = el.dataset.action;
    if (action === "modal-overlay") { if (e.target === el) closeModal(); return; }
    e.preventDefault();
    handleAction(action, el);
  }
  function onInput(e) {
    if (e.target.id === "quickInput") { showQuickResults(e.target.value); return; }
    if (e.target.id === "stratSearch") {
      const q = e.target.value.trim().toLowerCase();
      document.querySelectorAll("#strategyGrid .strategy-card").forEach(c => {
        c.style.display = !q || (c.dataset.search || "").toLowerCase().includes(q) ? "" : "none";
      });
    }
  }
  function onChange(e) {
    const id = e.target.id;
    if (id === "startRound") {
      draft.round = clamp(+e.target.value || 1, 1, 15);
      draft.gold = E.incomeForRound(tempRun(), draft.round);
      const inc = document.getElementById("startIncome");
      if (inc) inc.value = E.incomeForRound(tempRun(), draft.round);
      const g = document.getElementById("startGold"); if (g) g.value = draft.gold;
      saveDraft();
    }
    else if (id === "startLevel") { draft.level = clamp(+e.target.value || 1, 1, DATA.economy.maxLevel || 6); saveDraft(); }
    else if (id === "startHp") { draft.hp = clamp(+e.target.value || 28, 1, 99); saveDraft(); }
    else if (id === "startGold") { draft.gold = clamp(+e.target.value || 0, 0, 99); saveDraft(); }
    else if (id === "chkBan" || id === "chkStrat" || id === "chkTeam" || id === "chkShop") {
      draft.checklist = draft.checklist || {};
      draft.checklist[id.replace("chk", "").toLowerCase()] = e.target.checked;
      saveDraft();
    }
  }
  function onKeyDown(e) {
    if (e.key === "Escape") { closeModal(); hideQuickResults(); return; }
    const modalOpen = !!document.querySelector("#modalRoot .modal");
    if (modalOpen) return;
    const tag = (e.target.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea" || tag === "select";
    if (typing && e.target.id === "quickInput") {
      if (e.key === "Enter") {
        e.preventDefault();
        const v = e.target.value.trim();
        if (v && /[,，、;；\s]/.test(v)) { quickPickMany(v); return; }
        if (quickCursor >= 0 && quickMatches[quickCursor]) quickPick(quickMatches[quickCursor].name);
        else if (v) quickPickMany(v);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); if (!quickMatches.length) return;
        quickCursor = (quickCursor + (e.key === "ArrowDown" ? 1 : -1) + quickMatches.length) % quickMatches.length;
        document.querySelectorAll("#quickResults .quick-item").forEach((n, i) => n.classList.toggle("on", i === quickCursor));
        return;
      }
    }
    if (typing || e.ctrlKey || e.metaKey || e.altKey) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); }
      return;
    }
    if (!run) return;
    if (e.key === "/") { e.preventDefault(); const q = $("#quickInput"); if (q) q.focus(); return; }
    if (e.key >= "1" && e.key <= "5") { const i = +e.key - 1; if (run.shop[i] && run.shop[i].opId) { e.preventDefault(); handleAction("buy", { dataset: { index: String(i) } }); } return; }
    const k = e.key.toLowerCase();
    if (k === "r") { handleAction("refresh", { dataset: {} }); }
    else if (k === "l") { handleAction("levelup", { dataset: {} }); }
    else if (k === "n") { handleAction("next-round", { dataset: {} }); }
    else if (k === "p") { openPip(); }
    else if (k === "?") { openHelp(); }
    else if (k === "u") { undo(); }
  }

  function init() {
    if (!DATA || !E) {
      $("#boot").innerHTML = '<div style="color:#e26464;padding:30px;font-family:sans-serif">数据或引擎加载失败：请确认 data.js / engine.js 与 index.html 在同一目录。</div>';
      return;
    }
    draft = sanitizeDraft(loadJSON(DRAFT_KEY, null) || defaultDraft());
    savedRun = loadJSON(SAVE_KEY, null);
    if (savedRun) savedRun = normalizeRun(savedRun);
    const params = new URLSearchParams(location.search);
    if (params.get("reset") === "1") {
      try { localStorage.removeItem(SAVE_KEY); localStorage.removeItem(DRAFT_KEY); } catch (e) {}
      savedRun = null; draft = defaultDraft();
    }
    document.addEventListener("click", onClick);
    document.addEventListener("input", onInput);
    document.addEventListener("change", onChange);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("beforeunload", saveRun);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) pollOcr(); });
    window.addEventListener("focus", () => pollOcr());
    setTimeout(() => probeOcr(false), 350);
    setTimeout(() => { if (!ocr.available) probeOcr(false); }, 1600);
    setInterval(() => { if (!ocr.available) probeOcr(false); }, 8000);
    if (params.get("demo") === "1") {
      loadDemo();
      return;
    }
    if (params.get("step")) {
      draft.step = clamp(parseInt(params.get("step"), 10) || 1, 1, 3);
      renderSetup();
      $("#boot").classList.add("hidden");
      return;
    }
    renderSetup();
    if (params.get("debug") === "1") {
      setTimeout(() => {
        const w = window.innerWidth;
        const bad = Array.from(document.querySelectorAll("*")).filter(el => {
          const r = el.getBoundingClientRect();
          return r.right > w + 1 || r.width > w + 1;
        }).slice(0, 30).map(el => `${el.tagName}.${el.className} w=${Math.round(el.getBoundingClientRect().width)} r=${Math.round(el.getBoundingClientRect().right)}`);
        const pre = document.createElement("pre");
        pre.id = "debugOut";
        pre.textContent = `innerWidth=${w} scrollWidth=${document.documentElement.scrollWidth}\n` + bad.join("\n");
        document.body.appendChild(pre);
      }, 800);
    }
    $("#boot").classList.add("hidden");
    maybeOpenOcrPanel();
  }

  init();
})();
