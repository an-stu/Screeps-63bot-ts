// Verified outer Invader counter library (OuterInvaderPlan.candidates / choose / hasCounter):
// covers all tested forms with small single-creep plans whose boostRes matches boostable part types.
const assert = require("node:assert/strict");
const mock = require("./mock-sandbox.cjs");

const { sandbox: s } = mock.loadTsBundle({ otherShard: true, extraConstants: mock.loadOfficialConstants() });
s.Game.time = 500000;
s.Memory.rooms = s.Memory.rooms || {};

const FORMS = [{"key":"s1_Au","units":[[["move",5,null],["attack",5,null]]]},{"key":"s1_Ax","units":[[["move",5,null],["attack",5,"XUH2O"]]]},{"key":"s1_ATx","units":[[["tough",2,"XGHO2"],["move",5,null],["attack",3,"XUH2O"]]]},{"key":"s1_Ru","units":[[["move",5,null],["ranged_attack",5,null]]]},{"key":"s1_Rx","units":[[["tough",2,"XGHO2"],["move",5,null],["ranged_attack",3,"XKHO2"]]]},{"key":"s1_Hy","units":[[["move",5,null],["attack",3,null],["ranged_attack",2,null]]]},{"key":"s1_Hxl","units":[[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"p2_AA","units":[[["move",5,null],["attack",5,null]],[["move",5,null],["attack",5,null]]]},{"key":"p2_AH_l","units":[[["move",5,null],["attack",5,"UH2O"]],[["move",5,null],["heal",5,"LHO2"]]]},{"key":"p2_AH_x","units":[[["move",5,null],["attack",5,"XUH2O"]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"p2_RH_x","units":[[["tough",2,null],["move",5,null],["ranged_attack",3,"XKHO2"]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"p2_RR_x","units":[[["move",5,null],["ranged_attack",5,"KHO2"]],[["move",5,null],["ranged_attack",5,"XKHO2"]]]},{"key":"p2_HybH","units":[[["move",5,null],["attack",3,"UH2O"],["ranged_attack",2,"KHO2"]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"p2_HH","units":[[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"LHO2"]]]},{"key":"p2_TAt","units":[[["tough",2,"XGHO2"],["move",5,null],["attack",3,"XUH2O"]],[["move",5,null],["heal",5,null]]]},{"key":"t3_LIVE55","units":[[["move",5,null],["heal",5,"XLHO2"]],[["tough",2,null],["move",5,null],["ranged_attack",3,null]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"t3_RxHH","units":[[["tough",2,null],["move",5,null],["ranged_attack",3,"XKHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"LHO2"]]]},{"key":"t3_AxHH","units":[[["move",5,null],["attack",5,"XUH2O"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"LHO2"]]]},{"key":"t3_TxHH","units":[[["tough",2,"XGHO2"],["move",5,null],["attack",3,"XUH2O"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,null]]]},{"key":"t3_3H","units":[[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"t3_RRH","units":[[["move",5,null],["ranged_attack",5,"KHO2"]],[["move",5,null],["ranged_attack",5,"XKHO2"]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"t3_HybH","units":[[["move",5,null],["attack",3,null],["ranged_attack",2,null]],[["move",5,null],["attack",3,"UH2O"],["ranged_attack",2,"KHO2"]],[["move",5,null],["heal",5,"LHO2"]]]},{"key":"t3_AuHu","units":[[["move",5,null],["attack",5,null]],[["move",5,null],["attack",5,null]],[["move",5,null],["heal",5,null]]]},{"key":"q4_LIVE56","units":[[["move",5,null],["heal",5,"XLHO2"]],[["tough",2,"XGHO2"],["move",5,null],["ranged_attack",3,"XKHO2"]],[["move",5,null],["heal",5,null]],[["move",5,null],["heal",5,null]]]},{"key":"q4_3H_Ru","units":[[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["ranged_attack",5,null]]]},{"key":"q4_3H_Au","units":[[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["attack",5,null]]]},{"key":"q4_2R2H_x","units":[[["move",5,null],["ranged_attack",5,"KHO2"]],[["move",5,null],["ranged_attack",5,"XKHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]]]},{"key":"q4_2A2H","units":[[["move",5,null],["attack",5,"UH2O"]],[["tough",2,"XGHO2"],["move",5,null],["attack",3,"XUH2O"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"LHO2"]]]},{"key":"q4_RRHH_m","units":[[["tough",2,null],["move",5,null],["ranged_attack",3,null]],[["move",5,null],["ranged_attack",5,"KHO2"]],[["move",5,null],["heal",5,"LHO2"]],[["move",5,null],["heal",5,null]]]},{"key":"q4_Hyb2H","units":[[["move",5,null],["attack",3,"UH2O"],["ranged_attack",2,"KHO2"]],[["move",5,null],["attack",3,null],["ranged_attack",2,null]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,null]]]},{"key":"q4_unb_mix","units":[[["move",5,null],["attack",5,null]],[["move",5,null],["attack",5,null]],[["tough",2,null],["move",5,null],["ranged_attack",3,null]],[["move",5,null],["heal",5,null]]]},{"key":"f5_3H2R","units":[[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["ranged_attack",5,"KHO2"]],[["move",5,null],["ranged_attack",5,null]]]},{"key":"f5_2H2A1R","units":[[["move",5,null],["heal",5,"LHO2"]],[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["attack",5,"UH"]],[["move",5,null],["attack",5,null]],[["tough",2,null],["move",5,null],["ranged_attack",3,null]]]},{"key":"f5_2H2Tx","units":[[["move",5,null],["heal",5,"XLHO2"]],[["move",5,null],["heal",5,"LHO2"]],[["tough",2,"XGHO2"],["move",5,null],["attack",3,"XUH2O"]],[["tough",2,"XGHO2"],["move",5,null],["attack",3,"XUH2O"]],[["move",5,null],["attack",5,"UH"]]]},{"key":"f5_HybMix","units":[[["move",5,null],["attack",3,"UH2O"],["ranged_attack",2,"KHO2"]],[["move",5,null],["attack",3,null],["ranged_attack",2,null]],[["move",5,null],["attack",5,null]],[["move",5,null],["heal",5,"LHO2"]],[["tough",2,null],["move",5,null],["ranged_attack",3,null]]]}];

function makeUnits(form, ttl = 1400) {
    return form.units.map((segs, i) => {
        const body = [];
        for (const [pt, cnt, b] of segs) {
            for (let k = 0; k < cnt; k++) {
                const part = { type: pt, hits: 100 };
                if (b) part.boost = b;
                body.push(part);
            }
        }
        const c = { id: form.key + "_inv_" + i, body, ticksToLive: ttl };
        const p = s.OuterInvaderPlan.profile(c);
        assert.ok(p, "profile generated for " + form.key);
        return p;
    });
}

function boostTotal(plan) {
    return plan.boostRes ? Object.values(plan.boostRes).reduce((a, b) => a + b / 30, 0) : 0;
}

assert.ok(typeof s.OuterInvaderPlan.candidates === "function", "candidates exported");
assert.ok(typeof s.OuterInvaderPlan.hasCounter === "function", "hasCounter exported");

for (const form of FORMS) {
    const units = makeUnits(form);
    assert.equal(s.OuterInvaderPlan.hasCounter(units), true, "hasCounter covers " + form.key);
    const plan = s.OuterInvaderPlan.choose(units, 12900);
    assert.ok(plan && plan.verifiedCounter === true, "choose returns verified counter for " + form.key);
    assert.equal(plan.bodies.length, 1, form.key + " single-creep plan");
    assert.ok(plan.bodies[0].length <= 50, form.key + " body <= 50 parts");
    assert.equal(s.OuterInvaderPlan.plainSpeed(plan.bodies[0]), true, form.key + " plainSpeed");
    assert.ok(s.OuterInvaderPlan.cost(plan.bodies[0]) <= 12900, form.key + " cost within capacity");

    const br = plan.boostRes || {};
    for (const [mineral, amt] of Object.entries(br)) {
        assert.ok(amt > 0 && amt % 30 === 0, "boost amount multiple of 30");
        const eligible = plan.bodies[0].filter(pt => s.BOOSTS[pt] && s.BOOSTS[pt][mineral]).length;
        assert.ok(eligible >= amt / 30, form.key + " enough parts of type for " + mineral + " (" + eligible + " >= " + amt / 30 + ")");
    }

    const cands = s.OuterInvaderPlan.candidates(units, 12900);
    assert.ok(cands.length >= 1, "candidates non-empty for " + form.key);
    assert.equal(plan.key, cands[0].key, "choose returns first capacity-fitting candidate for " + form.key);
    for (const cp of cands) assert.equal(cp.verifiedCounter, true, "all bucket candidates verified for " + form.key);

    // Returned plan arrays must be fresh copies (mutating them never corrupts cached recipe templates).
    const beforeLen = plan.bodies[0].length;
    plan.bodies[0].push("move");
    if (plan.boostRes) Object.keys(plan.boostRes).forEach(k => { plan.boostRes[k] = 0; });
    const plan2 = s.OuterInvaderPlan.choose(units, 12900);
    assert.equal(plan2.bodies[0].length, beforeLen, "template body not mutated by caller");
    assert.deepEqual(s.OuterInvaderPlan.choose(units, 12900), plan2, "choose deterministic");

    // Capacity filter honored on every returned candidate.
    const lowCap = s.OuterInvaderPlan.candidates(units, 1800);
    for (const p of lowCap) assert.ok(s.OuterInvaderPlan.cost(p.bodies[0]) <= 1800, "low cap candidate cost <= 1800");
}

// Invalid / expired inputs rejected by hasCounter.
assert.equal(s.OuterInvaderPlan.hasCounter([]), false, "empty units rejected");
assert.equal(s.OuterInvaderPlan.hasCounter(null), false, "null rejected");
const expired = makeUnits(FORMS[0], 100);
expired[0].until = s.Game.time - 1;
assert.equal(s.OuterInvaderPlan.hasCounter(expired), false, "expired unit profile not treated as live counter group");

console.log("test-outer-counter ok (" + FORMS.length + " forms covered)");
