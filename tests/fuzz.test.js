const assert = require("assert");
const DATA = require("../data.js");
const E = require("../engine.js");

const modes = Object.keys(DATA.economy.modes);
const strats = [""].concat(DATA.strategies.map(s => s.name));
const styles = DATA.playstyles.map(p => p.id);
const cores = DATA.bonds.filter(b => b.kind === "core").map(b => b.name);
const extras = DATA.bonds.filter(b => b.kind === "extra" && b.bannable).map(b => b.name);
const pick = a => a[Math.floor(Math.random() * a.length)];
const shuffle = a => a.slice().sort(() => Math.random() - 0.5);
const ri = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
let failures = 0;

function fail(msg) { failures++; if (failures < 10) console.error("FAIL:", msg); }

for (let it = 0; it < 300; it++) {
  try {
    const modeId = pick(modes);
    const round = ri(1, 15);
    const level = ri(1, 6);
    const bans = { core: shuffle(cores).slice(0, ri(0, 3)), extra: shuffle(extras).slice(0, ri(0, 4)), ops: [] };
    const r = E.createRun({
      modeId, round, level, gold: ri(0, 25), hp: ri(1, 40), playstyle: pick(styles),
      strategyId: pick(strats), bans, targets: { core: shuffle(cores).slice(0, 2), extra: shuffle(extras).slice(0, 2) },
    });
    const avail = E.availableOperators(r);
    assert(avail.length > 20, "too few available ops");
    for (let i = 0; i < ri(0, 8); i++) {
      const o = pick(avail);
      r.board.push({ uid: "b" + it + "_" + i, opId: o.name, golden: Math.random() < 0.15 });
    }
    for (let i = 0; i < ri(0, 10); i++) {
      const o = pick(avail);
      r.bench.push({ uid: "e" + it + "_" + i, opId: o.name, golden: Math.random() < 0.15 });
    }
    for (const b of shuffle(DATA.bonds).slice(0, 5)) r.layers[b.name] = ri(0, 160);
    const shopNames = shuffle(avail).slice(0, E.shopSlots(r));
    shopNames.forEach((o, i) => { r.shop[i] = { opId: o.name, frozen: false }; });
    // all bond states valid
    const states = E.bondStates(r);
    assert.equal(states.length, 26);
    for (const s of states) {
      assert(Number.isFinite(s.count) && s.count >= 0, "bad count " + s.name);
      assert(Number.isFinite(s.layers) && s.layers >= 0, "bad layers " + s.name);
    }
    // score all available ops
    for (const o of avail.slice(0, 30)) {
      const sc = E.scoreOperator(r, o.name);
      assert(Number.isFinite(sc.score), "bad score " + o.name);
      assert(sc.score >= -1000 && sc.score <= 100, "score range " + sc.score);
    }
    const advice = E.getShopAdvice(r);
    assert(Array.isArray(advice.top));
    const plan = E.getPlan(r);
    const sum = plan.alloc.level + plan.alloc.buy + plan.alloc.roll + plan.alloc.keep;
    if (sum > r.gold + 0.01) fail(`alloc over budget ${sum} > ${r.gold} (${modeId}, R${round}, L${level})`);
    if (sum < r.gold - 1.01 && !(plan.carry) && r.shop.some(x => x && x.opId)) fail(`alloc leaves too much ${sum} < ${r.gold} (${modeId}, R${round}, L${level})`);
    for (const v of Object.values(plan.alloc)) assert(Number.isFinite(v) && v >= 0, "bad alloc");
    assert(typeof plan.headline === "string" && plan.headline.length > 0, "empty headline");
    E.getBenchAdvice(r);
    E.rollEstimate(r);
    // command state for every strategy
    for (const s of DATA.strategies) {
      if (s.command) {
        const rr = E.createRun({ modeId, strategyId: s.name, round, level, gold: 20, bans, targets: { core: [], extra: [] } });
        const st = E.commandState(rr, s.command.name);
        assert(st && typeof st.canUse === "boolean", "bad command state " + s.name);
      }
    }
    // mutate a bit
    if (r.shop.some(x => x && x.opId)) {
      const idx = r.shop.findIndex(x => x && x.opId);
      E.buySlot(r, idx);
    }
    E.refresh(r, { free: r.gold < 1 });
    if (r.level < 6 && r.gold >= (E.getUpgradeCost(r) || 0)) E.levelUp(r);
    E.nextRound(r, { hpLoss: ri(0, 5) });
  } catch (e) {
    fail(`iteration ${it}: ${e.stack}`);
  }
}

// modes sanity
for (const id of modes) {
  const r = E.createRun({ modeId: id });
  assert(E.mode(r).name, id);
  assert(E.getPlan(r).headline.length > 0);
}

if (failures) { console.error(failures + " failures"); process.exitCode = 1; }
else console.log("fuzz ok: 300 random states, all modes/strategies");
