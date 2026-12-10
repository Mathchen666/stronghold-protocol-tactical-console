const assert = require("assert");
const DATA = require("../data.js");
const E = require("../engine.js");

function run(opts = {}) { return E.createRun(Object.assign({ modeId: "single_normal" }, opts)); }
function bench(r, name, golden = false) { r.bench.push({ uid: "b" + Math.random(), opId: name, golden }); }
function board(r, name, golden = false) { r.board.push({ uid: "p" + Math.random(), opId: name, golden }); }

let passed = 0;
function test(name, fn) { try { fn(); passed++; console.log("ok  ", name); } catch (e) { console.error("FAIL", name, e.message); process.exitCode = 1; } }

test("data integrity", () => {
  assert.equal(DATA.bonds.length, 26);
  assert.equal(DATA.operators.length, 144);
  assert.equal(DATA.bonds.filter(b => b.kind === "core").length, 10);
  for (const o of DATA.operators) for (const b of o.bonds) assert(DATA.bonds.some(x => x.name === b), `${o.name} -> ${b}`);
  assert(DATA.strategies.length >= 30);
});

test("default run", () => {
  const r = run();
  assert.equal(r.round, 1);
  assert.equal(r.gold, 4);
  assert.equal(r.level, 1);
  assert.equal(r.hp, 28);
  assert.equal(E.getUpgradeCost(r), 5);
  assert.equal(E.shopSlots(r), 3);
});

test("ban logic: all core banned", () => {
  const r = run({ bans: { core: ["炎"], extra: [] } });
  // 老鲤 has 炎 + 投资人: core 炎 banned => banned
  assert.equal(E.isOpBanned(r, "老鲤"), true);
  // 烛煌 has 炎 + 维多利亚 + 迅捷: core 维多利亚 not banned => not banned
  assert.equal(E.isOpBanned(r, "烛煌"), false);
  // 灰喉 has only 精准: extra 精准 not banned => not banned
  assert.equal(E.isOpBanned(r, "灰喉"), false);
  const r2 = run({ bans: { core: [], extra: ["精准"] } });
  assert.equal(E.isOpBanned(r2, "灰喉"), true); // no core, all extras banned
  assert.equal(E.isOpBanned(r2, "能天使"), true); // not in data; unknown -> true
});

test("bond counts unique + economy bench", () => {
  const r = run();
  board(r, "拜松"); board(r, "拜松"); board(r, "乌有");
  let st = E.bondStateMap(r).get("炎");
  assert.equal(st.count, 2); // duplicate 拜松 counts once
  assert.equal(st.active, false);
  bench(r, "渡桥"); // 远见 counts from bench
  st = E.bondStateMap(r).get("远见");
  assert.equal(st.count, 1);
  board(r, "灰喉");
  st = E.bondStateMap(r).get("精准");
  assert.equal(st.active, false); // need 2
  board(r, "雪猎");
  st = E.bondStateMap(r).get("精准");
  assert.equal(st.active, true); // 2
  assert.equal(st.stage2, false); // 3
});

test("调和 adds core count", () => {
  const r = run();
  board(r, "魔王");
  board(r, "拜松"); board(r, "乌有");
  const st = E.bondStateMap(r).get("炎");
  assert.equal(st.baseCount, 2);
  assert.equal(st.count, 3);
  assert.equal(st.active, true);
});

test("triple merge", () => {
  const r = run({ gold: 20 });
  E.setShopSlot(r, 0, "拜松");
  let res = E.buySlot(r, 0);
  assert(res.ok);
  E.setShopSlot(r, 0, "拜松");
  res = E.buySlot(r, 0);
  assert(res.ok);
  E.setShopSlot(r, 0, "拜松");
  res = E.buySlot(r, 0);
  assert(res.ok && res.merged, "should merge");
  assert(r.bench.some(u => u.opId === "拜松" && u.golden));
  assert(r.pendingReward && r.pendingReward.tier === 2);
  const g = r.bench.find(u => u.opId === "拜松" && u.golden);
  E.deployFromBench(r, g.uid);
  assert.equal(E.bondStateMap(r).get("炎").count, 1);
});

test("upgrade cost decay and calibration", () => {
  const r = run({ gold: 50 });
  assert.equal(E.getUpgradeCost(r), 5);
  r.round = 3;
  assert.equal(E.getUpgradeCost(r), 3);
  E.calibrateUpgradeCost(r, 2);
  assert.equal(E.getUpgradeCost(r), 2);
  const res = E.levelUp(r);
  assert(res.ok);
  assert.equal(r.level, 2);
  assert.equal(E.getUpgradeCost(r), 8); // reset to base
  assert.equal(E.shopSlots(r), 4);
});

test("next round clears gold unless cannot", () => {
  const r = run({ gold: 7 });
  E.nextRound(r, { hpLoss: 2 });
  assert.equal(r.gold, E.incomeForRound(r, 2)); // 5
  assert.equal(r.hp, 26);
  assert.equal(r.round, 2);
  const c = run({ gold: 7, strategyId: "坎诺特" });
  E.nextRound(c, { hpLoss: 0 });
  assert.equal(c.gold, 7 + 1 + 5); // carry + bonus + income
});

test("老鲤 income", () => {
  const r = run({ strategyId: "老鲤", gold: 0 });
  assert.equal(E.incomeForRound(r, 1), 0);
  assert.equal(E.incomeForRound(r, 2), 0);
  assert.equal(E.incomeForRound(r, 3), 15);
});

test("plan within budget", () => {
  const r = run({ gold: 9 });
  board(r, "拜松"); board(r, "乌有");
  bench(r, "拜松");
  E.setShopSlot(r, 0, "仇白"); // 炎 + 灵巧, activates 3 炎
  E.setShopSlot(r, 1, "灰喉");
  E.setShopSlot(r, 2, "真理");
  const p = E.getPlan(r);
  assert(p.alloc.level + p.alloc.buy + p.alloc.roll + p.alloc.keep <= r.gold, JSON.stringify(p.alloc));
  assert(p.alloc.level + p.alloc.buy + p.alloc.roll + p.alloc.keep >= r.gold - 1);
  assert(p.headline.length > 0);
});

test("score excludes banned", () => {
  const r = run({ bans: { core: ["炎"], extra: [] } });
  const s = E.scoreOperator(r, "老鲤");
  assert.equal(s.banned, true);
  assert(s.score < 0);
});

test("command uses per round", () => {
  const r = run({ strategyId: "风丸", gold: 10 });
  const st = E.commandState(r, "纸片替身");
  assert(st.canUse);
  assert(E.useCommand(r, "纸片替身").ok);
  assert(E.useCommand(r, "纸片替身").ok);
  const third = E.useCommand(r, "纸片替身");
  assert.equal(third.ok, false);
  E.nextRound(r, {});
  assert(E.commandState(r, "纸片替身").canUse);
});

test("current 5+5 ban preset and mode economy", () => {
  assert.equal(DATA.economy.modes.single_normal.banCore, 5);
  assert.equal(DATA.economy.modes.single_normal.banExtra, 5);
  assert.equal(DATA.economy.modes.training.banCore, 0);
  assert.equal(DATA.economy.modes.training.banExtra, 0);
  const std = run({ modeId: "multi_normal", level: 4 });
  assert.equal(E.shopSlots(std), 4); // 联合标准 4/5 级为 4 格
  const ind = run({ modeId: "single_normal", level: 4 });
  assert.equal(E.shopSlots(ind), 5); // 规程 4 级起 5 格
  assert.equal(E.isOpBanned(std, "乌尔比安"), true); // 标准模拟不出现阿戈尔
  assert.equal(E.isOpBanned(ind, "乌尔比安"), false);
  const six = run({ level: 6 });
  assert.equal(E.getUpgradeCost(six), null);
});

test("hidden core round allowed", () => {
  const r = run({ round: 14 });
  E.nextRound(r, {});
  assert.equal(r.round, 15);
  assert.equal(r.finished, false);
});

test("death on hp loss", () => {
  const r = run({ hp: 1 });
  E.nextRound(r, { hpLoss: 2 });
  assert.equal(r.dead, true);
  assert.equal(E.nextRound(r, {}).ok, false);
});

test("妮芙 command limit upgrades", () => {
  const r = run({ strategyId: "妮芙", round: 1, gold: 20 });
  assert.equal(E.commandState(r, "溃心领域").limit, 1);
  r.round = 4;
  assert.equal(E.commandState(r, "溃心领域").limit, 2);
  r.round = 8;
  assert.equal(E.commandState(r, "溃心领域").limit, 3);
  r.round = 12;
  assert.equal(E.commandState(r, "溃心领域").limit, 4);
});

test("export text", () => {
  const r = run();
  board(r, "拜松"); board(r, "乌有"); board(r, "仇白");
  const txt = E.exportText(r);
  assert(txt.includes("第1回合"));
  assert(txt.includes("炎"));
});

console.log(`\n${passed} passed`);
