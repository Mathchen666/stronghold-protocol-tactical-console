/* 卫戍协议 · 战术台 — 决策引擎（纯逻辑，可 Node 测试） */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory(require("./data.js"));
  else root.SPEngine = factory(root.SP_DATA);
})(typeof globalThis !== "undefined" ? globalThis : this, function (DATA) {
  "use strict";

  const MODES = DATA.economy.modes;
  const OP = new Map(DATA.operators.map(o => [o.name, o]));
  const BOND = new Map(DATA.bonds.map(b => [b.name, b]));
  const STRAT = new Map(DATA.strategies.map(s => [s.name, s]));
  const ECON_BONDS = new Set(["远见", "奇迹", "投资人", "助力"]);
  const TIER_VALUE = { 1: 1.6, 2: 3.4, 3: 5.4, 4: 7.4, 5: 10.2, 6: 13.4 };
  const MERGE = 3;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const uniq = arr => Array.from(new Set(arr));
  const sum = arr => arr.reduce((a, b) => a + b, 0);
  const pct = v => Math.round(v * 100);
  const money = v => Math.max(0, Math.round(v));

  function mode(run) { return MODES[run.modeId] || MODES[DATA.economy.defaultMode]; }
  function strategy(run) { return run.strategyId && STRAT.get(run.strategyId) || null; }
  function playstyle(run) { return DATA.playstyles.find(p => p.id === run.playstyle) || DATA.playstyles[0]; }
  function w(run) { return playstyle(run).weights; }

  function createRun(opts = {}) {
    const modeId = opts.modeId || DATA.economy.defaultMode;
    const m = MODES[modeId] || MODES[DATA.economy.defaultMode];
    const strat = opts.strategyId ? STRAT.get(opts.strategyId) : null;
    const round = clamp(opts.round || 1, 1, 15);
    const level = clamp(opts.level || 1, 1, DATA.economy.maxLevel || 6);
    const hp = clamp(opts.hp != null ? opts.hp : (strat && strat.hp) || m.hp || 28, 0, 99);
    const income = DATA.economy.income[round] || 0;
    const run = {
      v: 1,
      startedAt: Date.now(),
      modeId,
      playstyle: opts.playstyle || "balanced",
      strategyId: opts.strategyId || "",
      bans: {
        core: uniq((opts.bans && opts.bans.core) || []),
        extra: uniq((opts.bans && opts.bans.extra) || []),
        ops: uniq((opts.bans && opts.bans.ops) || []),
      },
      targets: {
        core: uniq((opts.targets && opts.targets.core) || []),
        extra: uniq((opts.targets && opts.targets.extra) || []),
      },
      round,
      level,
      levelRound: opts.levelRound || 1,
      hp,
      gold: clamp(opts.gold != null ? opts.gold : income, 0, 99),
      roundStartGold: clamp(opts.gold != null ? opts.gold : income, 0, 99),
      upgradeBase: Object.assign({}, m.upgradeCosts.reduce((acc, v, i) => (acc[i + 1] = v, acc), {})),
      shop: Array.from({ length: (m.slots || DATA.economy.slots)[level - 1] || 3 }, () => null),
      bench: [],
      board: [],
      layers: {},
      spent: 0,
      refreshCount: 0,
      refreshThisRound: 0,
      boughtBondCounts: {},
      freeRefresh: 0,
      pendingGold: 0,
      pendingReward: null,
      seq: 1,
      log: [],
      eventDone: {},
      commandUses: {},
      commandRoundUses: {},
      commandCooldowns: {},
      equipDiscount: 0,
      phase: "prep",
      dead: false,
      finished: false,
      confirmedBans: !!opts.confirmedBans,
      notes: opts.notes || "",
    };
    if (opts.hp == null && strat && strat.hp) run.hp = strat.hp;
    log(run, "start", `第${run.round}回合开始 · ${m.name} · 生命${run.hp} · 资金${run.gold}`);
    return run;
  }

  function log(run, type, text) {
    run.log.unshift({ t: Date.now(), round: run.round, type, text });
    if (run.log.length > 300) run.log.length = 300;
  }

  function uid(run) { return "u" + (run.seq++) + "_" + Math.random().toString(36).slice(2, 6); }

  // ---------- bans ----------
  function bannedBondSet(run) {
    return new Set([...(run.bans.core || []), ...(run.bans.extra || [])]);
  }
  function isBondBanned(run, name) { return bannedBondSet(run).has(name) || (mode(run).excludeBonds || []).includes(name); }
  function isOpBanned(run, nameOrOp) {
    const op = typeof nameOrOp === "string" ? OP.get(nameOrOp) : nameOrOp;
    if (!op) return true;
    if ((run.bans.ops || []).includes(op.name)) return true;
    const banned = bannedBondSet(run);
    const excluded = new Set(mode(run).excludeBonds || []);
    const bonds = (op.bonds || []).filter(b => BOND.has(b) && !excluded.has(b));
    // 当前模式没有激活任何所属盟约 → 该干员不会出现在本局卡池。
    if (!bonds.length) return true;
    const coreBonds = bonds.filter(b => BOND.get(b).kind === "core");
    // 规则：所属核心盟约全部被禁 → 禁用；若无核心盟约，则全部非核心盟约被禁 → 禁用。
    if (coreBonds.length) return coreBonds.every(b => banned.has(b));
    const extraBonds = bonds.filter(b => BOND.get(b).kind === "extra" && BOND.get(b).bannable);
    if (!extraBonds.length) return false;
    return extraBonds.every(b => banned.has(b));
  }
  function bannedOperators(run) {
    return DATA.operators.filter(o => isOpBanned(run, o)).map(o => o.name);
  }
  function availableOperators(run) {
    return DATA.operators.filter(o => !isOpBanned(run, o));
  }
  function banSummary(run) {
    const ops = bannedOperators(run);
    return {
      core: run.bans.core.slice(),
      extra: run.bans.extra.slice(),
      ops,
      opCount: ops.length,
      modeLimit: { core: mode(run).banCore, extra: mode(run).banExtra },
      valid: run.bans.core.length <= mode(run).banCore && run.bans.extra.length <= mode(run).banExtra,
    };
  }

  // ---------- economy ----------
  function incomeForRound(run, round) {
    const strat = strategy(run);
    if (strat && strat.flags && strat.flags.incomeOverride && strat.flags.incomeOverride[String(round)] != null) {
      return strat.flags.incomeOverride[String(round)];
    }
    return DATA.economy.income[round] || 0;
  }
  function getUpgradeCost(run) {
    if (run.level >= DATA.economy.maxLevel) return null;
    const base = run.upgradeBase[run.level] != null ? run.upgradeBase[run.level] : mode(run).upgradeCosts[run.level - 1];
    const elapsed = Math.max(0, run.round - run.levelRound);
    return Math.max(0, base - elapsed);
  }
  function calibrateUpgradeCost(run, displayed) {
    if (run.level >= DATA.economy.maxLevel) return;
    const elapsed = Math.max(0, run.round - run.levelRound);
    run.upgradeBase[run.level] = Math.max(0, Math.round(displayed) + elapsed);
    log(run, "calibrate", `校准${run.level}→${run.level + 1}升级基础费为${run.upgradeBase[run.level]}（本回合显示${getUpgradeCost(run)}）`);
  }
  function shopSlots(run) {
    const slots = mode(run).slots || DATA.economy.slots;
    const base = slots[run.level - 1] || slots[slots.length - 1];
    return Math.max(base, 3);
  }
  function effectiveCost(run, op) {
    let cost = op.cost;
    const layers = run.layers["远见"] || 0;
    if (op.bonds.includes("远见")) {
      if (layers >= 150) cost -= 2;
      else if (layers >= 80) cost -= 1;
    }
    return Math.max(0, cost);
  }
  function sellPrice(run, unit) {
    const op = OP.get(unit.opId);
    if (!op) return 1;
    return op.sell != null ? op.sell : DATA.economy.sell;
  }
  function totalSpent(run) { return run.spent; }

  // ---------- units ----------
  function locUnits(run, loc) { return loc === "board" ? run.board : run.bench; }
  function allUnits(run) { return run.board.concat(run.bench); }
  function opOf(unit) { return OP.get(unit.opId); }
  function unitName(unit) { return unit.opId; }
  function copiesOf(run, name) {
    return allUnits(run).reduce((n, u) => n + (u.opId === name ? (u.golden ? 3 : 1) : 0), 0);
  }
  function goldenOf(run, name) { return allUnits(run).some(u => u.opId === name && u.golden); }
  function mergeCountOf(op) { return op.mergeCount || MERGE; }

  // ---------- bonds ----------
  function bondStates(run) {
    const banned = bannedBondSet(run);
    const excluded = new Set(mode(run).excludeBonds || []);
    const board = run.board.map(u => ({ u, op: OP.get(u.opId) })).filter(x => x.op);
    const bench = run.bench.map(u => ({ u, op: OP.get(u.opId) })).filter(x => x.op);
    const harmony = board.some(x => x.op.bonds.includes("调和"));
    return DATA.bonds.map(b => {
      if (excluded.has(b.name)) {
        return {
          bond: b, name: b.name, kind: b.kind, need: b.need, thresholds: b.thresholds,
          count: 0, baseCount: 0, layers: run.layers[b.name] || 0, active: false, stage2: false,
          banned: true, unavailable: true, benchCounts: !!b.benchCounts,
          onBoard: [], onBench: [], candidates: [], nextCount: null, near: false, needMore: b.need,
        };
      }
      const units = b.benchCounts ? board.concat(bench) : board;
      let count;
      if (b.name === "绝技") {
        count = board.filter(x => x.u.golden).length;
      } else if (b.name === "独行") {
        count = new Set(units.filter(x => x.op.bonds.includes("独行")).map(x => x.op.name)).size;
      } else {
        count = new Set(units.filter(x => x.op.bonds.includes(b.name)).map(x => x.op.name)).size;
      }
      const baseCount = count;
      if (b.kind === "core" && harmony) count += 1;
      const layers = run.layers[b.name] || 0;
      const isBanned = banned.has(b.name);
      const active = !isBanned && (b.name === "独行" ? count === 1 : count >= b.need);
      let stage2 = false;
      if (b.kind === "core") stage2 = count >= 6;
      else if (b.name === "远见") stage2 = layers >= 80;
      else if (b.name === "奇迹" || b.name === "投资人") stage2 = layers >= 100;
      else if (b.name === "突袭") stage2 = layers >= 50;
      else if (b.name === "迅捷" || b.name === "灵巧") stage2 = layers >= 40;
      else if (b.name === "绝技") stage2 = count >= 2;
      else if (b.thresholds && b.thresholds.length) stage2 = count >= Math.max(...b.thresholds);
      const onBoard = new Set(board.filter(x => x.op.bonds.includes(b.name)).map(x => x.op.name));
      const onBench = new Set(bench.filter(x => x.op.bonds.includes(b.name)).map(x => x.op.name));
      const candidates = availableOperators(run).filter(o => o.bonds.includes(b.name) && !onBoard.has(o.name));
      const nextCount = count < b.need ? b.need : (b.kind === "core" ? (count < 6 ? 6 : null) : (b.thresholds && count < Math.max(...b.thresholds) ? Math.max(...b.thresholds) : null));
      return {
        bond: b, name: b.name, kind: b.kind, need: b.need, thresholds: b.thresholds,
        count, baseCount, layers, active, stage2, banned: isBanned,
        benchCounts: !!b.benchCounts, onBoard: Array.from(onBoard), onBench: Array.from(onBench),
        candidates: candidates.map(o => o.name), nextCount,
        near: !isBanned && !active && count === b.need - 1,
        needMore: Math.max(0, b.need - count),
      };
    });
  }
  function bondStateMap(run) { return new Map(bondStates(run).map(s => [s.name, s])); }

  function candidatesForBond(run, name) {
    const states = bondStateMap(run);
    const st = states.get(name);
    if (!st || st.banned) return [];
    return st.candidates.filter(n => !st.onBoard.includes(n)).map(n => ({ name: n, where: run.shop.some(s => s && s.opId === n) ? "shop" : (run.bench.some(u => u.opId === n) ? "bench" : "pool") }));
  }

  // ---------- scoring ----------
  function scoreOperator(run, name, opts = {}) {
    const op = OP.get(name);
    if (!op || isOpBanned(run, op)) return { name, score: -999, cost: 0, reasons: ["本局禁用"], tags: ["禁用"], banned: true };
    const states = bondStateMap(run);
    const weights = w(run);
    const boardHas = run.board.some(u => u.opId === name);
    const boardFull = run.board.length >= DATA.economy.board;
    const copies = copiesOf(run, name);
    const mc = mergeCountOf(op);
    const willMerge = copies > 0 && copies % mc === mc - 1;
    const makesPair = copies > 0 && copies % mc === 1;
    const cost = effectiveCost(run, op);
    let score = 5.5;
    const reasons = [];
    const tags = [];

    // per-bond value
    for (const bn of op.bonds) {
      const st = states.get(bn);
      if (!st || st.banned) continue;
      if (bn === "独行" && !boardHas && st.count >= 1) {
        score -= 30;
        reasons.push("会破坏【独行】（场上只能有1名）");
        tags.push("冲突");
        continue;
      }
      const adds = boardHas ? 0 : 1;
      const after = st.count + adds;
      const isTarget = run.targets.core.includes(bn) || run.targets.extra.includes(bn);
      if (isTarget) { score += st.kind === "core" ? 7 : 5; tags.push("主盟约"); }
      if (!st.active && after >= st.need) {
        score += (st.kind === "core" ? 22 : 16) * weights.activation;
        reasons.push(`补上【${bn}】第${st.need}名，激活${st.kind === "core" ? "核心" : "附加"}盟约`);
        tags.push("激活");
      } else if (st.active && st.kind === "core" && st.count < 6 && after >= 6) {
        score += 26 * weights.activation;
        reasons.push(`【${bn}】达到6名，解锁二阶段`);
        tags.push("6名");
      } else if (!st.active && after === st.need - 1) {
        score += 7 * weights.activation;
        reasons.push(`【${bn}】还差1名到${st.need}`);
        tags.push("差1");
      } else if (st.active && isTarget && !boardHas) {
        score += 3;
      }
      if (st.kind === "extra" && st.thresholds && st.thresholds.length && st.count < Math.max(...st.thresholds) && after >= Math.max(...st.thresholds)) {
        score += 9 * weights.activation;
        reasons.push(`【${bn}】强化档${Math.max(...st.thresholds)}名`);
      }
    }

    // merge / pair
    if (willMerge) {
      score += 34 * weights.triple;
      reasons.unshift(`已有的第${mc - 1}张：买入即三连晋级，精锐+高1阶奖励`);
      tags.unshift("三连");
    } else if (makesPair) {
      score += 8 * weights.triple;
      reasons.push("已有1张，补对子");
      tags.push("对子");
    } else if (copies >= 3) {
      score += 3;
    }

    // tier / carry
    score += TIER_VALUE[op.tier] * weights.tier;
    if (op.tier >= 5 && run.round >= 6) { score += 3.5; tags.push("高质量"); }
    if (op.tier <= 2 && run.round <= 3) { score += 3; reasons.push("低费前期过渡"); tags.push("过渡"); }
    if (op.tier <= 2 && run.round >= 10) { score -= 4; }

    // econ
    const econBonds = op.bonds.filter(b => ECON_BONDS.has(b) && !isBondBanned(run, b));
    if (econBonds.length) {
      score += 5.5 * weights.econ * (op.econ ? 1.15 : 1);
      if (econBonds.some(b => (states.get(b) || {}).active || (states.get(b) || {}).near)) {
        score += 3 * weights.econ;
        reasons.push(`${econBonds.join("/")}：运营盟约`);
        tags.push("运营");
      }
    }
    if (op.onGet && run.layers["投资人"] >= 0 && (states.get("投资人") || {}).active) {
      score += 4 * weights.econ;
      reasons.push("投资人：获得时特质触发2次");
    }

    // board fit
    if (boardFull && !willMerge && !tags.includes("激活") && !tags.includes("6名")) {
      score -= 12;
      reasons.push("战场已满：需要先撤人");
    }
    if (run.board.length < 3) { score += 7; reasons.push("战场缺人，先补场面"); }
    if (!boardHas && !boardFull) tags.push("可上阵");

    // strategy preferences
    const strat = strategy(run);
    if (strat && strat.preferBonds && op.bonds.some(b => strat.preferBonds.includes(b))) {
      score += 6;
      reasons.push(`策略偏好【${op.bonds.find(b => strat.preferBonds.includes(b))}】`);
    }
    if (strat && strat.id === "伊奥莱塔·罗素" && willMerge) score += 5;
    if (strat && strat.id === "华法琳" && op.tier >= 5) score += 2;

    // budget sanity
    if (cost > run.gold) {
      score -= 18;
      reasons.push("资金不足");
      tags.push("买不起");
    }

    score = Math.max(0, Math.min(100, score));
    return {
      name, score: Math.round(score * 10) / 10, cost, reasons: uniq(reasons).slice(0, 4),
      tags: uniq(tags), banned: false, willMerge, makesPair, copies, tier: op.tier,
      bonds: op.bonds, affordable: cost <= run.gold,
    };
  }

  function getShopAdvice(run) {
    const slots = run.shop.map((s, i) => ({ slot: s, index: i }))
      .filter(x => x.slot && x.slot.opId && !x.slot.bought);
    const scored = slots.map(x => {
      const sc = scoreOperator(run, x.slot.opId);
      return Object.assign({ index: x.index }, sc);
    }).sort((a, b) => b.score - a.score);
    const activations = [];
    const states = bondStateMap(run);
    for (const s of scored) {
      const op = OP.get(s.name);
      if (!op) continue;
      for (const bn of op.bonds) {
        const st = states.get(bn);
        if (st && !st.banned && !st.active && !st.onBoard.includes(op.name) && bn !== "独行" && st.count + 1 >= st.need) activations.push({ bond: bn, name: s.name });
      }
    }
    return {
      scored,
      top: scored.slice(0, 4),
      best: scored[0] || null,
      activations: uniq(activations.map(a => a.bond)),
      triples: scored.filter(s => s.willMerge),
      affordable: scored.filter(s => s.affordable),
    };
  }

  function getBenchAdvice(run) {
    const states = bondStateMap(run);
    const out = [];
    for (const u of run.bench) {
      const op = OP.get(u.opId);
      if (!op) continue;
      let gain = 0; const reasons = [];
      for (const bn of op.bonds) {
        const st = states.get(bn);
        if (!st || st.banned) continue;
        if (!st.active && st.count + 1 >= st.need) { gain += 20; reasons.push(`激活【${bn}】`); }
        else if (st.kind === "core" && st.count < 6 && st.count + 1 >= 6) { gain += 24; reasons.push(`【${bn}】6名`); }
        else if (st.near) { gain += 8; reasons.push(`【${bn}】差1`); }
      }
      if (u.golden) gain += 6;
      if (gain > 0) out.push({ unit: u, name: u.opId, gain, reasons });
    }
    return out.sort((a, b) => b.gain - a.gain);
  }

  // ---------- roll expectation ----------
  function rollEstimate(run) {
    const lvl = run.level;
    const avail = availableOperators(run).filter(o => o.tier <= lvl);
    let total = 0;
    const copiesByName = new Map();
    for (const o of avail) {
      const copies = poolCopies(o.tier);
      const owned = copiesOf(run, o.name);
      const left = Math.max(0, copies - owned);
      copiesByName.set(o.name, left);
      total += left;
    }
    const states = bondStateMap(run);
    const wanted = new Set();
    for (const bn of run.targets.core.concat(run.targets.extra)) {
      const st = states.get(bn);
      if (!st || st.banned || st.active) continue;
      for (const o of avail) if (o.bonds.includes(bn) && !st.onBoard.includes(o.name)) wanted.add(o.name);
    }
    for (const u of allUnits(run)) {
      const op = OP.get(u.opId);
      if (!op) continue;
      if (copiesOf(run, op.name) % mergeCountOf(op) === 1 || copiesOf(run, op.name) % mergeCountOf(op) === 2) wanted.add(op.name);
    }
    let wantedCopies = 0;
    for (const n of wanted) wantedCopies += copiesByName.get(n) || 0;
    const p = total > 0 ? wantedCopies / total : 0;
    const slots = shopSlots(run);
    const hit = 1 - Math.pow(1 - Math.min(0.95, p), slots);
    return { p, hit, slots, wanted: wanted.size, total };
  }
  function poolCopies(tier) {
    // community/research pool counts; fall back to 10
    return { 1: 12, 2: 14, 3: 18, 4: 16, 5: 8, 6: 5 }[tier] || 10;
  }

  // ---------- plan ----------
  function getPlan(run) {
    const m = mode(run);
    const strat = strategy(run);
    const weights = w(run);
    const gold = run.gold;
    const upCost = getUpgradeCost(run);
    const slots = shopSlots(run);
    const advice = getShopAdvice(run);
    const roll = rollEstimate(run);
    const states = bondStates(run);
    const activeCount = states.filter(s => s.active).length;
    const near = states.filter(s => s.near && !s.banned && s.count > 0 && !["调和", "独行", "绝技"].includes(s.name));
    const warnings = [];
    const reasons = [];

    // level value
    const pace = { fast: 2.2, balanced: 2.7, greed: 2.9, stabilize: 3.2 }[run.playstyle] || 2.7;
    const targetLevel = Math.min(6, 1 + Math.floor((run.round - 1) / pace));
    let levelValue = 0;
    if (run.level < (DATA.economy.maxLevel || 6) && upCost != null) {
      levelValue = 8 * weights.level;
      if (run.level < targetLevel) { levelValue += 18; reasons.push(`当前${run.level}本 < 节奏目标${targetLevel}本`); }
      else if (run.level === targetLevel) levelValue += 4;
      else levelValue -= 8;
      if (upCost === 0) { levelValue += 45; reasons.push("升级费已降到0，直接升"); }
      if (run.level === 3 && upCost <= gold) { levelValue += 5; reasons.push("升4本多1个商店格"); }
      if (run.level === 5 && run.round >= 8) { levelValue += 9; reasons.push("第8回合后该冲6本"); }
      if (run.hp <= 10) { levelValue -= 12; warnings.push("血量偏低：优先买战力，不要裸升"); }
      if (run.board.length < 4) { levelValue -= 6; }
      if (run.playstyle === "stabilize" && run.hp <= 15) levelValue -= 8;
    }
    if (upCost != null && upCost > gold) levelValue -= 18;
    if (run.level >= (DATA.economy.maxLevel || 6)) levelValue = 0;

    // buy value
    const topBuys = advice.scored.filter(s => s.affordable);
    const bestBuy = topBuys[0] || null;
    const buyValue = bestBuy ? bestBuy.score + (bestBuy.willMerge ? 15 : 0) : 0;
    const mustBuy = topBuys.filter(s => s.willMerge || s.tags.includes("激活") || s.tags.includes("6名") || s.score >= 46);

    // allocate
    const alloc = { level: 0, buy: 0, roll: 0, keep: 0 };
    let remaining = gold;
    const planBuys = [];
    const doLevel = upCost != null && upCost <= remaining && (levelValue >= buyValue * 0.85 || upCost === 0 || (run.level < targetLevel && run.round <= 5 && levelValue >= 12));
    if (doLevel) {
      alloc.level = upCost; remaining -= upCost;
      reasons.unshift(`升${run.level + 1}本：花${upCost}，${run.level === 3 ? "多1个商店格，" : ""}提高高费出现率`);
    }

    // must buys first
    for (const b of mustBuy) {
      if (b.cost <= remaining) {
        planBuys.push(b); alloc.buy += b.cost; remaining -= b.cost;
      }
    }
    // then best score per gold
    const rest = topBuys.filter(b => !planBuys.includes(b)).sort((a, b) => (b.score / Math.max(1, b.cost)) - (a.score / Math.max(1, a.cost)));
    for (const b of rest) {
      if (b.cost <= remaining && b.score >= 18) {
        planBuys.push(b); alloc.buy += b.cost; remaining -= b.cost;
      }
    }

    // roll
    let rollCount = 0;
    const rollValue = roll.hit * 100 * weights.refresh;
    if (remaining >= 1 && rollValue >= 28 && (planBuys.length === 0 || remaining >= 2) && run.shop.filter(s => s && s.opId).length > 0) {
      rollCount = Math.min(2, Math.floor(remaining / 1));
      alloc.roll = rollCount;
      remaining -= rollCount;
      reasons.push(`刷新${rollCount}次：目标命中率约${pct(roll.hit)}%`);
    }

    // leftover
    alloc.keep = remaining;
    const carry = !!(strat && strat.flags && strat.flags.carryGold);
    if (!carry && remaining > 0) {
      warnings.push("本回合资金会清零：不要把可用的钱留到战斗");
      if (upCost != null && !doLevel && remaining >= upCost && levelValue > 0) {
        alloc.level = upCost;
        alloc.keep -= upCost;
        reasons.unshift(`剩余${remaining}会清零，改为一键升${run.level + 1}本`);
      } else if (remaining >= 1 && run.shop.some(s => s && s.opId)) {
        const extra = Math.min(2, remaining);
        alloc.roll += extra;
        alloc.keep -= extra;
        reasons.push(`剩余${remaining}会清零，用于刷新`);
      }
    } else if (carry && remaining > 0) {
      reasons.push(`坎诺特：留${remaining}可继承${remaining >= 5 ? "，且下回合+1" : ""}`);
    }
    alloc.keep = Math.max(0, alloc.keep);
    if (!run.shop.some(s => s && s.opId)) {
      warnings.unshift("商店为空：先把本回合刷到的干员录进来");
    }
    if (run.dead) warnings.unshift("本局已结束：可以新开一局或复盘");
    if (run.finished) warnings.unshift("本局已通关：可以新开一局或复盘");

    // headline
    const parts = [];
    if (alloc.level) parts.push(`升${run.level + 1}本(-${alloc.level})`);
    if (planBuys.length) parts.push(`买${planBuys.length}张(-${alloc.buy})`);
    if (alloc.roll) parts.push(`刷${alloc.roll}次(-${alloc.roll})`);
    if (alloc.keep) parts.push(`留${alloc.keep}`);
    const headline = parts.length ? parts.join(" → ") : "本回合没有可执行动作";

    if (!activeCount && run.round >= 3) warnings.push("还没有激活任何盟约：优先把主盟约凑到3名");
    if (run.board.length >= DATA.economy.board) warnings.push("战场已满：买牌前先决定撤谁");
    if (run.bench.length >= DATA.economy.bench) warnings.push("整备区已满：先上阵或出售");
    if (near.length) warnings.push(`差1名激活：${near.slice(0, 3).map(s => `【${s.name}】${s.count}/${s.need}`).join("、")}`);
    const mergeNow = advice.triples.filter(t => t.affordable);
    if (mergeNow.length) warnings.unshift(`三连机会：${mergeNow.map(t => t.name).join("、")}`);

    return {
      headline, alloc, planBuys, reasons: uniq(reasons).slice(0, 6), warnings: uniq(warnings).slice(0, 6),
      levelValue: Math.round(levelValue), buyValue: Math.round(buyValue), rollValue: Math.round(rollValue),
      roll, targetLevel, upCost, slots, carry, activeCount,
      next: nextRoundPreview(run),
    };
  }

  function nextRoundPreview(run) {
    const rows = [];
    let gold = run.gold;
    let pending = (run.pendingGold || 0) + (run.pending_卡西米尔 || 0);
    const strat = strategy(run);
    const carry = !!(strat && strat.flags && strat.flags.carryGold);
    let level = run.level;
    let levelRound = run.levelRound;
    for (let i = 1; i <= 3; i++) {
      const r = run.round + i;
      if (r > 15) break;
      const leftover = gold;
      const kept = carry ? leftover : 0;
      const bonus = carry && leftover >= 5 ? 1 : 0;
      const income = incomeForRound(run, r);
      gold = kept + bonus + income + pending;
      pending = 0;
      const base = run.upgradeBase[level] != null ? run.upgradeBase[level] : mode(run).upgradeCosts[level - 1];
      const cost = level < (DATA.economy.maxLevel || 6) ? Math.max(0, base - Math.max(0, r - levelRound)) : null;
      rows.push({ round: r, income, gold, upgradeCost: cost, level });
    }
    return rows;
  }

  // ---------- actions ----------
  function ensureShop(run) {
    const n = shopSlots(run);
    while (run.shop.length < n) run.shop.push(null);
    if (run.shop.length > n) run.shop.length = n;
  }

  function setShopSlot(run, index, name) {
    ensureShop(run);
    if (index < 0 || index >= run.shop.length) return { ok: false, msg: "槽位不存在" };
    if (name && isOpBanned(run, name)) return { ok: false, msg: "该干员本局被禁用" };
    run.shop[index] = name ? { opId: name, frozen: false } : null;
    return { ok: true };
  }
  function toggleFreeze(run, index) {
    const s = run.shop[index];
    if (!s) return { ok: false, msg: "空槽位" };
    s.frozen = !s.frozen;
    return { ok: true };
  }
  function clearShop(run) { run.shop = Array.from({ length: shopSlots(run) }, () => null); }

  function addUnit(run, name, { golden = false, toBoard = false } = {}) {
    const op = OP.get(name);
    if (!op) return { ok: false, msg: "未知干员" };
    const unit = { uid: uid(run), opId: name, golden: !!golden };
    if (toBoard && run.board.length < DATA.economy.board) run.board.push(unit);
    else if (run.bench.length < DATA.economy.bench) run.bench.push(unit);
    else return { ok: false, msg: "整备区已满" };
    return { ok: true, unit };
  }

  function buySlot(run, index, opts = {}) {
    ensureShop(run);
    const slot = run.shop[index];
    if (!slot || !slot.opId) return { ok: false, msg: "空槽位" };
    const op = OP.get(slot.opId);
    if (!op) return { ok: false, msg: "未知干员" };
    if (isOpBanned(run, op)) return { ok: false, msg: "该干员本局被禁用" };
    const cost = effectiveCost(run, op);
    if (run.gold < cost) return { ok: false, msg: `资金不足（需要${cost}）` };
    const copies = copiesOf(run, op.name);
    const mc = mergeCountOf(op);
    const willMerge = copies > 0 && copies % mc === mc - 1;
    if (!willMerge) {
      const canBoard = !!opts.toBoard && run.board.length < DATA.economy.board;
      const canBench = run.bench.length < DATA.economy.bench;
      if (!canBoard && !canBench) return { ok: false, msg: "整备区已满（10），先上阵或出售" };
    }

    run.gold -= cost;
    run.spent += cost;
    run.shop[index] = null;
    run.boughtBondCounts = run.boughtBondCounts || {};
    for (const b of op.bonds) run.boughtBondCounts[b] = (run.boughtBondCounts[b] || 0) + 1;
    // 玛恩纳 / 卡西米尔购买计数
    const strat = strategy(run);
    if (strat && strat.flags && strat.flags.goldPerBoughtBond) {
      const f = strat.flags.goldPerBoughtBond;
      if (op.bonds.includes(f.bond)) {
        const key = "pending_" + f.bond;
        run[key] = Math.min(f.cap, (run[key] || 0) + f.amount);
      }
    }

    if (willMerge) {
      // remove two normal copies (prefer bench, then board)
      let removed = [];
      for (const loc of [run.bench, run.board]) {
        for (let i = loc.length - 1; i >= 0 && removed.length < 2; i--) {
          if (loc[i].opId === op.name && !loc[i].golden) { removed.push({ unit: loc[i], loc }); loc.splice(i, 1); }
        }
      }
      const fromBoard = removed.some(r => r.loc === run.board);
      const goldenUnit = { uid: uid(run), opId: op.name, golden: true };
      if (fromBoard && run.board.length < DATA.economy.board) run.board.push(goldenUnit);
      else if (run.bench.length < DATA.economy.bench) run.bench.push(goldenUnit);
      else run.bench.push(goldenUnit);
      run.pendingReward = { tier: Math.min(6, op.tier + 1), round: run.round };
      log(run, "merge", `${op.name} 三连晋级为精锐！获得一次${Math.min(6, op.tier + 1)}阶三选一奖励`);
      return { ok: true, merged: true, name: op.name, cost, golden: true, rewardTier: Math.min(6, op.tier + 1) };
    }

    const add = addUnit(run, op.name, { toBoard: !!opts.toBoard });
    if (!add.ok) { run.gold += cost; run.spent -= cost; return add; }
    log(run, "buy", `买入 ${op.name}（T${op.tier}，-${cost}）`);
    return { ok: true, name: op.name, cost, unit: add.unit };
  }

  function rewardChoices(run) {
    const tier = run.pendingReward ? run.pendingReward.tier : 1;
    const pool = availableOperators(run).filter(o => o.tier === tier);
    const shuffled = pool.slice().sort(() => Math.random() - 0.5).slice(0, 3);
    return shuffled.map(o => o.name);
  }
  function takeReward(run, name) {
    if (!run.pendingReward) return { ok: false, msg: "没有待选奖励" };
    const op = OP.get(name);
    if (!op || isOpBanned(run, op)) return { ok: false, msg: "不可选" };
    const add = addUnit(run, name, {});
    if (!add.ok) return add;
    run.pendingReward = null;
    log(run, "reward", `晋级奖励选择 ${name}（免费）`);
    return { ok: true };
  }

  function sellUnit(run, uidValue) {
    for (const loc of [run.board, run.bench]) {
      const i = loc.findIndex(u => u.uid === uidValue);
      if (i >= 0) {
        const [u] = loc.splice(i, 1);
        const price = sellPrice(run, u);
        run.gold += price;
        log(run, "sell", `出售 ${u.opId}${u.golden ? "（精锐）" : ""}（+${price}）`);
        return { ok: true, price, name: u.opId };
      }
    }
    return { ok: false, msg: "找不到该单位" };
  }
  function moveUnit(run, uidValue, toBoard) {
    const from = toBoard ? run.bench : run.board;
    const to = toBoard ? run.board : run.bench;
    const i = from.findIndex(u => u.uid === uidValue);
    if (i < 0) return { ok: false, msg: "找不到该单位" };
    if (to.length >= (toBoard ? DATA.economy.board : DATA.economy.bench)) {
      return { ok: false, msg: toBoard ? "战场已满（8）" : "整备区已满（10）" };
    }
    const [u] = from.splice(i, 1);
    to.push(u);
    log(run, "move", `${toBoard ? "上阵" : "撤回"} ${u.opId}${u.golden ? "（精锐）" : ""}`);
    return { ok: true };
  }
  function deployFromBench(run, uidValue) { return moveUnit(run, uidValue, true); }
  function recallToBench(run, uidValue) { return moveUnit(run, uidValue, false); }

  function refresh(run, { free = false, special = false, reason = "" } = {}) {
    let cost = DATA.economy.refresh;
    if (free) cost = 0;
    else if (run.freeRefresh > 0) { run.freeRefresh -= 1; cost = 0; }
    if (run.gold < cost) return { ok: false, msg: "资金不足" };
    run.gold -= cost;
    run.spent += cost;
    run.refreshCount += 1;
    run.refreshThisRound += 1;
    clearShop(run);
    const strat = strategy(run);
    let extra = "";
    if (strat && strat.flags && strat.flags.refreshReward) {
      const f = strat.flags.refreshReward;
      const n = Math.floor(run.refreshThisRound / f.every);
      if (n > 0 && n <= f.cap) extra = ` · 本回合刷新${run.refreshThisRound}次，可触发${f.bond}干员奖励`;
    }
    log(run, "refresh", `刷新${special ? "（特殊）" : ""}${cost ? `（-${cost}）` : "（免费）"}${reason ? " · " + reason : ""}${extra}`);
    return { ok: true, cost, freeRefresh: run.freeRefresh };
  }

  function levelUp(run) {
    if (run.level >= (DATA.economy.maxLevel || 6)) return { ok: false, msg: "已到6本" };
    const cost = getUpgradeCost(run);
    if (cost == null) return { ok: false, msg: "无法升级" };
    if (run.gold < cost) return { ok: false, msg: `资金不足（需要${cost}）` };
    run.gold -= cost;
    run.spent += cost;
    run.level += 1;
    run.levelRound = run.round;
    ensureShop(run);
    log(run, "level", `升级调度中心至${run.level}级（-${cost}）`);
    return { ok: true, level: run.level, cost };
  }

  function setLayer(run, bondName, value) {
    run.layers[bondName] = Math.max(0, Math.round(value || 0));
    return { ok: true };
  }
  function addLayer(run, bondName, delta) {
    run.layers[bondName] = Math.max(0, (run.layers[bondName] || 0) + delta);
    return { ok: true, layers: run.layers[bondName] };
  }

  function setBans(run, bans) {
    const excluded = new Set(mode(run).excludeBonds || []);
    run.bans = {
      core: uniq((bans && bans.core) || []).filter(n => BOND.has(n) && BOND.get(n).kind === "core" && !excluded.has(n)),
      extra: uniq((bans && bans.extra) || []).filter(n => BOND.has(n) && BOND.get(n).kind === "extra" && BOND.get(n).bannable && !excluded.has(n)),
      ops: uniq((bans && bans.ops) || []),
    };
    return { ok: true };
  }
  function setTargets(run, targets) {
    run.targets = {
      core: uniq((targets && targets.core) || []).filter(n => BOND.has(n) && BOND.get(n).kind === "core"),
      extra: uniq((targets && targets.extra) || []).filter(n => BOND.has(n) && BOND.get(n).kind === "extra" && BOND.get(n).bannable),
    };
    return { ok: true };
  }

  // ---------- strategy commands ----------
  function commandState(run, cmdId) {
    const strat = strategy(run);
    if (!strat || !strat.command) return null;
    const cmd = strat.command;
    const perRun = /\/场/.test(cmd.uses);
    const used = perRun ? ((run.commandUses || {})[cmdId] || 0) : ((run.commandRoundUses || {})[cmdId] || 0);
    const cd = (run.commandCooldowns || {})[cmdId] || 0;
    const limitBase = /(\d+)\/回合/.test(cmd.uses) ? parseInt(cmd.uses, 10) : (perRun ? 1 : 1);
    const limit = limitBase + (strat.id === "妮芙" ? [4, 8, 12].filter(r => run.round >= r).length : 0);
    let locked = false;
    if (cmd.unlockRound && run.round < cmd.unlockRound) locked = true;
    if (strat.flags && strat.flags.spendUnlock) {
      const tier = strat.flags.spendUnlock.filter(v => run.spent >= v).length;
      if (tier === 0) locked = true;
    }
    return {
      cmd, used, limit, perRun, cd, locked,
      remaining: perRun ? Math.max(0, limit - used) : Math.max(0, limit - used),
      canUse: !locked && cd <= 0 && (perRun ? used < limit : used < limit) && run.gold >= (cmd.cost || 0),
    };
  }
  function useCommand(run, cmdId, opts = {}) {
    const st = commandState(run, cmdId);
    if (!st) return { ok: false, msg: "当前策略没有指令" };
    if (st.locked) return { ok: false, msg: "指令尚未解锁" };
    if (st.cd > 0) return { ok: false, msg: `冷却中（${st.cd}回合）` };
    if (st.used >= st.limit) return { ok: false, msg: "本回合/本场次数已用完" };
    const cost = st.cmd.cost || 0;
    if (run.gold < cost) return { ok: false, msg: "资金不足" };
    run.gold -= cost;
    run.spent += cost;
    run.commandUses = run.commandUses || {};
    run.commandRoundUses = run.commandRoundUses || {};
    if (st.perRun) run.commandUses[cmdId] = (run.commandUses[cmdId] || 0) + 1;
    else run.commandRoundUses[cmdId] = (run.commandRoundUses[cmdId] || 0) + 1;
    if (st.cmd.cooldown && typeof st.cmd.cooldown === "number") run.commandCooldowns[cmdId] = st.cmd.cooldown;
    let extra = "";
    const strat = strategy(run);
    if (strat && strat.id === "小贾斯汀") {
      const gain = 1 + Math.floor(Math.random() * 6);
      run.gold += gain;
      run.commandCooldowns[cmdId] = gain;
      extra = ` 获得${gain}资金，冷却${gain}回合`;
    } else if (strat && strat.id === "雅拉") {
      run.shop = Array.from({ length: shopSlots(run) }, () => null);
      extra = " 商店已重置：请在游戏内刷新，并录入出现的干员";
    } else if (strat && strat.id === "渡桥") {
      run.shop = Array.from({ length: shopSlots(run) }, () => null);
      extra = " 特殊刷新：请在游戏内刷新，并录入出现的干员";
    } else if (strat && strat.id === "天空盒") {
      run.equipDiscount = (run.equipDiscount || 0) + 1;
      extra = ` 下一件装备-1（累计-${run.equipDiscount}）`;
    }
    log(run, "command", `使用指令【${st.cmd.name}】${cost ? `（-${cost}）` : ""}${extra}${opts.target ? " · 目标：" + opts.target : ""}`);
    return { ok: true, extra, command: st.cmd };
  }

  function strategyEvents(run, round) {
    const s = strategy(run);
    if (!s) return [];
    const out = [];
    (s.events || []).forEach((e, i) => {
      if (e.round === round) out.push({ key: `${round}:${i}`, text: e.text, kind: "strategy", done: !!run.eventDone[`${round}:${i}`] });
    });
    if (s.id === "鸭爵" && round >= 5) out.push({ key: `${round}:yajue`, text: "赏金敌人：击杀可+1资金", kind: "strategy", done: !!run.eventDone[`${round}:yajue`] });
    return out;
  }
  function toggleEvent(run, key) {
    run.eventDone[key] = !run.eventDone[key];
    return { ok: true, done: run.eventDone[key] };
  }

  // ---------- round ----------
  function nextRound(run, opts = {}) {
    if (run.dead) return { ok: false, msg: "本局已结束" };
    const m = mode(run);
    const hpLoss = clamp(parseInt(opts.hpLoss || 0, 10) || 0, 0, 99);
    const leftover = run.gold;
    const strat = strategy(run);
    const carry = !!(strat && strat.flags && strat.flags.carryGold);
    let bonus = 0;
    if (carry && leftover >= 5 && strat.flags.minGoldBonus) bonus = strat.flags.minGoldBonus.amount || 1;
    const nextRoundNo = run.round + 1;
    const income = incomeForRound(run, nextRoundNo);
    let pending = run.pendingGold || 0;
    if (run.pending_卡西米尔) { pending += run.pending_卡西米尔; run.pending_卡西米尔 = 0; }
    run.gold = (carry ? leftover : 0) + bonus + income + pending;
    run.pendingGold = 0;
    run.hp = clamp(run.hp - hpLoss, 0, 999);
    run.round = nextRoundNo;
    run.roundStartGold = run.gold;
    run.phase = "prep";
    run.refreshThisRound = 0;
    run.boughtBondCounts = {};
    run.commandRoundUses = {};
    if (run.pendingReward) log(run, "warn", "晋级奖励未选择，已失效");
    run.pendingReward = null;
    for (const k of Object.keys(run.commandCooldowns)) run.commandCooldowns[k] = Math.max(0, (run.commandCooldowns[k] || 0) - 1);
    // shop: keep frozen, clear others
    const n = shopSlots(run);
    const kept = [];
    for (const s of run.shop) if (s && s.frozen) kept.push(s);
    run.shop = kept.slice(0, n);
    ensureShop(run);
    if (run.hp <= 0) {
      run.dead = true;
      log(run, "dead", "目标生命归零，本局结束");
      return { ok: true, dead: true, round: run.round };
    }
    if (run.round > m.boss && !(m.hidden && run.round === m.hidden)) {
      run.finished = true;
      log(run, "finish", "已完成领袖战");
      return { ok: true, finished: true, round: run.round };
    }
    log(run, "round", `第${run.round}回合 · 收入${income}${bonus ? ` · 坎诺特+${bonus}` : ""}${pending ? ` · 延迟+${pending}` : ""} · 资金${run.gold}${hpLoss ? ` · 生命-${hpLoss}` : ""}`);
    return { ok: true, round: run.round, income, bonus, pending, hpLoss, gold: run.gold };
  }

  function finishRun(run) { run.finished = true; log(run, "finish", "手动结束本局"); return { ok: true }; }

  // ---------- setup helpers ----------
  function recommendCores(run) {
    const banned = bannedBondSet(run);
    const avail = availableOperators(run);
    const out = [];
    for (const b of DATA.bonds.filter(x => x.kind === "core")) {
      if (banned.has(b.name)) continue;
      const members = avail.filter(o => o.bonds.includes(b.name));
      const t6 = members.filter(o => o.tier === 6).length;
      const t5 = members.filter(o => o.tier === 5).length;
      const counts = {};
      for (const o of members) for (const bn of o.bonds) if (bn !== b.name) counts[bn] = (counts[bn] || 0) + 1;
      const overlaps = Object.entries(counts).filter(([n, c]) => c >= 3 && BOND.has(n) && !BOND.get(n).special && !banned.has(n)).sort((a, b) => b[1] - a[1]);
      let score = members.length * 2.2 + t6 * 4 + t5 * 2 + overlaps.length * 3;
      if (members.length < 6) score -= (6 - members.length) * 8;
      const reasons = [
        `可用${members.length}名（6名二阶段${members.length >= 6 ? "可达成" : "困难"}）`,
        t6 ? `T6 ${t6}名` : "",
        overlaps.length ? `协同：${overlaps.slice(0, 3).map(x => x[0]).join("/")}` : "",
      ].filter(Boolean);
      out.push({ name: b.name, score: Math.round(score * 10) / 10, members: members.length, t6, t5, overlaps: overlaps.slice(0, 4).map(x => x[0]), reasons, color: b.color });
    }
    return out.sort((a, b) => b.score - a.score);
  }
  function recommendTargets(run, coreName) {
    const avail = availableOperators(run);
    const banned = bannedBondSet(run);
    const members = avail.filter(o => o.bonds.includes(coreName));
    const counts = {};
    for (const o of members) for (const bn of o.bonds) if (bn !== coreName) counts[bn] = (counts[bn] || 0) + 1;
    return Object.entries(counts)
      .filter(([n, c]) => c >= 2 && BOND.has(n) && BOND.get(n).kind === "extra" && BOND.get(n).bannable && !banned.has(n))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([n, c]) => ({ name: n, count: c, color: BOND.get(n).color }));
  }

  function snapshot(run) { return JSON.parse(JSON.stringify(run)); }

  function exportText(run) {
    const m = mode(run);
    const s = strategy(run);
    const states = bondStates(run).filter(x => x.count > 0 || x.active);
    return [
      `卫戍协议·战术台 — 第${run.round}回合`,
      `${m.name} | 生命${run.hp} | 资金${run.gold} | ${run.level}本 | 升级费${getUpgradeCost(run) ?? "-"}`,
      `禁用核心：${run.bans.core.join("、") || "无"}；禁用附加：${run.bans.extra.join("、") || "无"}`,
      `策略：${s ? s.name : "未选"}`,
      `盟约：${states.map(x => `${x.name}${x.count}/${x.need}${x.active ? "✓" : ""}${x.layers ? `(${x.layers}层)` : ""}`).join("  ") || "无"}`,
      `战场：${run.board.map(u => u.opId + (u.golden ? "★" : "")).join("、") || "空"}`,
      `整备：${run.bench.map(u => u.opId + (u.golden ? "★" : "")).join("、") || "空"}`,
      `建议：${getPlan(run).headline}`,
    ].join("\n");
  }

  return {
    DATA,
    createRun, snapshot, mode, strategy, playstyle,
    incomeForRound, getUpgradeCost, calibrateUpgradeCost, shopSlots, effectiveCost, sellPrice, totalSpent,
    isBondBanned, isOpBanned, bannedOperators, availableOperators, banSummary,
    bondStates, bondStateMap, candidatesForBond,
    scoreOperator, getShopAdvice, getBenchAdvice, rollEstimate,
    getPlan, nextRoundPreview,
    setShopSlot, toggleFreeze, clearShop, buySlot, rewardChoices, takeReward,
    sellUnit, moveUnit, deployFromBench, recallToBench,
    refresh, levelUp, setLayer, addLayer, setBans, setTargets,
    commandState, useCommand, strategyEvents, toggleEvent,
    nextRound, finishRun, recommendCores, recommendTargets, exportText,
    log,
  };
});
