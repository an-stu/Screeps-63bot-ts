/**
 * 全自动拆建掠夺（无旗子、纯 Memory 驱动）：
 *  发现自家 RCL8 附近他人认领房间 -> 安全路线（不穿行他人认领 controller）+ 最近可用 donor
 *  -> 单只满配 RA+HEAL T3 拆 tower/spawn/nuker/powerSpawn/extension 与挡路/压货 rampart（保 lab/storage/terminal）
 *  -> 最多按 CPU 并发 4 辆 40C+10M（XKH2O+XZHO2）先贵非能量再能量搬空 -> 全部回收后下一房。
 */

const KILL_TYPES = ["tower", "spawn", "nuker", "powerSpawn", "extension"];
const KILL_ORDER: { [k: string]: number } = { tower: 0, spawn: 1, nuker: 2, powerSpawn: 3, extension: 4 };
const PROTECT_TYPES: { [k: string]: number } = { lab: 1, storage: 1, terminal: 1, controller: 1 };
const SHOOT_OK: { [k: string]: number } = { tower: 1, spawn: 1, nuker: 1, powerSpawn: 1, extension: 1, rampart: 1, constructedWall: 1 };
const LOOT_STORE_TYPES: { [k: string]: number } = { storage: 1, terminal: 1, lab: 1, factory: 1 };
const BOOST_SLOT_OF: { [k: string]: number } = { XGHO2: 0, XKH2O: 0, XKHO2: 1, XZHO2: 2, XLHO2: 3 };
// 默认目标严格限定为指定攻击的 sidney 房间（W35N51 已按用户要求完成略过）；其它房必须经 Memory.autoRaidInclude 显式添加
const DEFAULT_TARGETS = ["W29N56", "W28N52", "W28N56", "W27N54"];

const ROLE_M = "dismantleST";
const ROLE_H = "dismantleSTHaul";
const ROLE_PREP = "dsPrep";

function myName(): string {
    return (global as any).WHO_AM_I || "an_w";
}

function roomControllerOwner(room: any): string | null {
    const owner = room && room.controller && room.controller.owner;
    if (!owner) return null;
    return owner.username || String(owner);
}

function offsetRoomName(roomName: string, dx: number, dy: number): string | undefined {
    const m = roomName.match(/^([EW])(\d+)([NS])(\d+)$/);
    if (!m) return undefined;
    const x = (m[1] === "E" ? Number(m[2]) : -Number(m[2]) - 1) + dx;
    const y = (m[3] === "N" ? -Number(m[4]) - 1 : Number(m[4])) + dy;
    const xs = x >= 0 ? "E" + x : "W" + (-x - 1);
    const ys = y >= 0 ? "S" + y : "N" + (-y - 1);
    return xs + ys;
}

function rangeTo(a: any, b: any): number {
    const pa = a.pos || a, pb = b.pos || b;
    return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
}

function structsAt(pos: any, room?: any): any[] {
    if (pos && typeof pos.lookFor === "function") return pos.lookFor(LOOK_STRUCTURES) || [];
    if (room && typeof room.lookForAt === "function") return room.lookForAt(LOOK_STRUCTURES, pos.x, pos.y) || [];
    return [];
}

function hasRampOn(pos: any, room?: any): boolean {
    return structsAt(pos, room).some((s: any) => s && s.structureType === STRUCTURE_RAMPART);
}

function storeKeys(store: any): string[] {
    if (!store) return [];
    return typeof store.getResTypeList === "function" ? store.getResTypeList() : Object.keys(store);
}

function nonEnergyAmt(store: any): number {
    let n = 0;
    for (const k of storeKeys(store)) if (k !== RESOURCE_ENERGY) n += store[k] || 0;
    return n;
}

function ensureMem(): any {
    const M = Memory as any;
    if (!M.autoRaid) {
        M.autoRaid = {
            active: null,
            done: {},
            skip: { W35N51: "userSkipDone" },
            noRoute: {},
            owners: {},
            fixedLabs: {},
            candidates: [],
            reports: {},
            dlv: {},
        };
    }
    const ar = M.autoRaid;
    ar.done = ar.done || {};
    ar.skip = ar.skip = ar.skip || { W35N51: "userSkipDone" };
    ar.noRoute = ar.noRoute || {};
    ar.owners = ar.owners || {};
    ar.fixedLabs = ar.fixedLabs || {};
    ar.candidates = ar.candidates || [];
    ar.reports = ar.reports || {};
    ar.dlv = ar.dlv || {};
    return ar;
}

function terrainOnlyCostMatrix(roomName: string): any {
    const g: any = global as any;
    const cache = g._autoRaidTM || (g._autoRaidTM = { tick: -1, m: {} });
    if (cache.tick !== Game.time) { cache.tick = Game.time; cache.m = {}; }
    if (cache.m[roomName]) return cache.m[roomName];
    const cm = new PathFinder.CostMatrix();
    const ter = Game.map.getRoomTerrain(roomName);
    for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) {
        if (ter.get(x, y) & TERRAIN_MASK_WALL) cm.set(x, y, 255);
    }
    cache.m[roomName] = cm;
    return cm;
}

const pro: any = {
    KILL_TYPES,
    BOOST_SLOT_OF,
    ROLE_DISMANTLE: ROLE_M,
    ROLE_HAUL: ROLE_H,

    getDismantlerBody(): string[] {
        return Array(6).fill(TOUGH).concat(Array(22).fill(RANGED_ATTACK), Array(10).fill(MOVE), Array(12).fill(HEAL));
    },

    getDismantlerBoost(): any {
        return { XGHO2: 180, XKHO2: 660, XZHO2: 300, XLHO2: 360 };
    },

    getHaulerBody(): string[] {
        return Array(40).fill(CARRY).concat(Array(10).fill(MOVE));
    },

    getHaulerBoost(): any {
        return { XKH2O: 1200, XZHO2: 300 };
    },

    isAllowedTarget(rn: string): boolean {
        const M = Memory as any;
        if (M.autoRaidAllNeighbors === true) return true;
        const extra: string[] = Array.isArray(M.autoRaidInclude) ? M.autoRaidInclude : [];
        return DEFAULT_TARGETS.includes(rn) || extra.includes(rn);
    },

    isProtected(s: any): boolean {
        return !s || PROTECT_TYPES[s.structureType] === 1;
    },

    canShootRaid(target: any, room?: any): boolean {
        if (!target || target.my || !(target.hits > 0)) return false;
        if (pro.isProtected(target) || !SHOOT_OK[target.structureType]) return false;
        if (target.structureType === STRUCTURE_RAMPART || target.structureType === STRUCTURE_WALL) return true;
        return !hasRampOn(target.pos, room);
    },

    selectAutoRaidGoal(cr: any, structs: any[], getter?: (p: any) => any[]): any {
        const room = cr.room;
        const getT = getter || ((p: any) => structsAt(p, room));
        const kill: any[] = [];
        for (const s of structs || []) {
            if (!s || s.my || !(s.hits > 0) || !KILL_TYPES.includes(s.structureType)) continue;
            kill.push({ s, pr: KILL_ORDER[s.structureType] });
        }
        if (kill.length) {
            kill.sort((a, b) => a.pr - b.pr || rangeTo(cr.pos, a.s.pos) - rangeTo(cr.pos, b.s.pos));
            const first = kill[0].s;
            const ramp = getT(first.pos).find((r: any) => r && r.structureType === STRUCTURE_RAMPART && !r.my);
            return { target: ramp || first, structure: ramp || first, kind: ramp ? "coverRam" : "kill", base: first };
        }
        const cov: any[] = [];
        for (const s of structs || []) {
            if (!s || s.my || !(s.hits > 0) || !LOOT_STORE_TYPES[s.structureType]) continue;
            const ramp = getT(s.pos).find((r: any) => r && r.structureType === STRUCTURE_RAMPART && !r.my);
            if (ramp) cov.push({ r: ramp, s, pr: s.structureType === STRUCTURE_STORAGE ? 0 : s.structureType === STRUCTURE_TERMINAL ? 1 : 2 });
        }
        if (cov.length) {
            cov.sort((a, b) => a.pr - b.pr || rangeTo(cr.pos, a.r.pos) - rangeTo(cr.pos, b.r.pos));
            return { target: cov[0].r, structure: cov[0].r, kind: "lootRam", base: cov[0].s };
        }
        return undefined;
    },

    allowedHaulers(): number {
        if (Game.shard?.name !== "shard3") return 4;
        if (typeof MIN_CPU !== "undefined" && MIN_CPU) return 1;
        const b = Game.cpu.bucket;
        if (b < 1200) return 1;
        if (b < 2500) return 2;
        return 4;
    },

    getPriceMap(): any {
        const g: any = global as any;
        const pm = g._autoRaidPrice || (g._autoRaidPrice = { t: -999999, p: {} });
        if (Game.time - pm.t < 5000) return pm.p;
        const all: string[] = (typeof RESOURCES_ALL !== "undefined" ? (RESOURCES_ALL as any) : Object.keys((global as any).RES_PRIORITY_MAP || {})) || [];
        const out: any = {};
        for (const r of all) {
            if (!r) continue;
            if (r === RESOURCE_ENERGY) { out[r] = 0.02; continue; }
            let price = 0;
            try {
                const mkt: any = Game.market as any;
            if (mkt && typeof mkt.getOrderBook === "function") {
                    const ob = mkt.getOrderBook("sell", r);
                    if (ob && ob.length && ob[0] && ob[0].price) price = ob[0].price;
                }
            } catch (e) { /* market offline fallback below */ }
            if (!price) price = (((global as any).RES_PRIORITY_MAP || {})[r] || 8) * 0.25;
            out[r] = price;
        }
        out[RESOURCE_ENERGY] = 0.02;
        pm.p = out; pm.t = Game.time;
        return out;
    },

    selectLootCandidate(cr: any, prices?: any): any {
        const room = cr.room;
        const pr = prices || pro.getPriceMap();
        const cands: any[] = [];
        const pushStore = (obj: any, isRuin: boolean) => {
            if (!obj || (!isRuin && obj.my) || !obj.store) return;
            if (hasRampOn(obj.pos, room)) return;
            for (const r of storeKeys(obj.store)) {
                const amt = obj.store[r] || 0;
                if (amt <= 0) continue;
                const price = r === RESOURCE_ENERGY ? (pr[RESOURCE_ENERGY] || 0.02) : (pr[r] || 1);
                cands.push({ kind: "store", obj, res: r, resType: r, amt, price, d: rangeTo(cr.pos, obj.pos) });
            }
        };
        const structs = typeof room.getStructures === "function" ? room.getStructures() : room.find(FIND_STRUCTURES);
        for (const s of structs || []) {
            if (s && !s.my && LOOT_STORE_TYPES[s.structureType]) pushStore(s, false);
        }
        for (const ru of (typeof room.find === "function" ? (room.find(FIND_RUINS) || []) : [])) pushStore(ru, true);
        for (const d of (typeof room.find === "function" ? (room.find(FIND_DROPPED_RESOURCES) || []) : [])) {
            const rt = d.resourceType || d.type || RESOURCE_ENERGY;
            const amt = d.amount || 0;
            if (amt <= 5) continue;
            cands.push({ kind: "drop", obj: d, res: rt, resType: rt, amt, price: rt === RESOURCE_ENERGY ? (pr[RESOURCE_ENERGY] || 0.02) : (pr[rt] || 1), d: rangeTo(cr.pos, d.pos) });
        }
        if (!cands.length) return undefined;
        cands.sort((a, b) => b.price - a.price || a.d - b.d || b.amt - a.amt);
        return cands[0];
    },

    recordVisibleOwners(ar: any): void {
        const owners = ar.owners;
        for (const rn in Game.rooms) {
            const r: any = Game.rooms[rn];
            if (!r || !r.controller) continue;
            const o = r.my ? myName() : roomControllerOwner(r);
            owners[rn] = { o, l: r.controller.level || 0, t: Game.time };
        }
    },

    canTransit(rn: string, fromRoom: string, toRoom: string, owners: any): boolean {
        if (rn === fromRoom || rn === toRoom) return true;
        const st = Game.map.getRoomStatus ? Game.map.getRoomStatus(rn) : undefined;
        if (st && st.status && st.status !== "normal") return false;
        const vis: any = Game.rooms && Game.rooms[rn];
        if (vis) {
            if (vis.my || !vis.controller) return true;
            const o = roomControllerOwner(vis);
            return !o || o === myName();
        }
        const entry = owners && owners[rn];
        if (!entry) return false;
        return !entry.o || entry.o === myName();
    },

    findSafeRoute(fromRoom: string, toRoom: string): string[] | undefined {
        if (typeof Game.map.findRoute !== "function") return undefined;
        const g: any = global as any;
        const cache = g._autoRaidRouteCache || (g._autoRaidRouteCache = {});
        const key = fromRoom + ">" + toRoom;
        const hit = cache[key];
        if (hit && Game.time - hit.t < 50) return hit.route;
        const owners = (Memory as any).autoRaid && (Memory as any).autoRaid.owners;
        const ret = Game.map.findRoute(fromRoom, toRoom, {
            routeCallback: (r: string) => pro.canTransit(r, fromRoom, toRoom, owners) ? 1 : Infinity,
        });
        let route: string[] | undefined = undefined;
        if (Array.isArray(ret)) route = (ret as any[]).map((s: any) => typeof s === "string" ? s : ((s as any).room || (s as any).roomName));
        cache[key] = { t: Game.time, route };
        return route;
    },

    safeMove(cr: any, destPos: any, opts?: any): any {
        const moveOpts = Object.assign({ range: 1, reusePath: 10 }, opts || {});
        const curRoom = cr.pos.roomName;
        const dstRoom = destPos.roomName || (destPos.pos && destPos.pos.roomName);
        if (curRoom === dstRoom || typeof Game.map.findRoute !== "function") {
            return cr.moveTo(destPos, moveOpts);
        }
        const route = pro.findSafeRoute(curRoom, dstRoom);
        if (!route) return ERR_NO_PATH;
        if (!route.length) return cr.moveTo(destPos, moveOpts);
        const nextRoom = route[0];
        const owners = (Memory as any).autoRaid && (Memory as any).autoRaid.owners;
        if (!pro.canTransit(nextRoom, curRoom, dstRoom, owners)) return ERR_NO_PATH;
        if (nextRoom === curRoom) return cr.moveTo(destPos, moveOpts);
        if (nextRoom === dstRoom) return cr.moveTo(destPos, Object.assign({}, moveOpts, { maxRooms: 2 }));
        const wp = new RoomPosition(25, 25, nextRoom);
        return cr.moveTo(wp, Object.assign({}, moveOpts, { range: 23, maxRooms: 2 }));
    },

    unbanRoom(targetRoom: string): void {
        const g: any = global as any;
        try {
            if (g.StrategyDismantleST && typeof g.StrategyDismantleST.unbanTargetRoom === "function") {
                g.StrategyDismantleST.unbanTargetRoom(targetRoom);
                return;
            }
        } catch (e) { /* fall through */ }
        if (Array.isArray((Memory as any).betterMoveAvoidRooms)) {
            (Memory as any).betterMoveAvoidRooms = (Memory as any).betterMoveAvoidRooms.filter((r: string) => r !== targetRoom);
        }
    },

    sendRecycle(cr: any): any {
        cr.memory.tasks = [UtilsTask.taskData("recycleCreep")];
        return cr.execLastTask();
    },

    // ── 归属观测缓存 ──
    _obsT: {} as { [k: string]: number },

    queueUnknownRouteOwners(fromRoom: string, toRoom: string, ar: any): number {
        if (typeof Game.map.findRoute !== "function") return 0;
        const raw = Game.map.findRoute(fromRoom, toRoom);
        if (!Array.isArray(raw)) return 0;
        const unknown: string[] = [];
        for (const step of raw) {
            const rn = typeof step === "string" ? step : ((step as any).room || (step as any).roomName);
            if (!rn || rn === fromRoom || rn === toRoom || Game.rooms[rn]) continue;
            const e = ar.owners[rn];
            if (e && Game.time - (e.t || 0) < 8000) continue;
            unknown.push(rn);
        }
        if (!unknown.length) return 0;
        const obsRooms: any[] = Object.values(Game.rooms).filter((r: any) => r && r.my && r.observer && r.observer.observeRoom);
        if (!obsRooms.length) return 0;
        const pq: any = (global as any).StationObserver && (global as any).StationObserver.PriorityObserveRoomQueue;
        let issued = 0;
        for (const rn of unknown.slice(0, 10)) {
            if (pro._obsT[rn] && Game.time - pro._obsT[rn] < 20) continue;
            if (pq && !(typeof MIN_CPU !== "undefined" && MIN_CPU)) {
                let bestObs: any = null, bestLen = 60;
                for (const r of obsRooms) {
                    if (Game.map.getRoomLinearDistance(r.name, rn) > 10) continue;
                    const q = pq[r.observer.id] || [];
                    if (q.includes(rn)) { bestObs = null; bestLen = -1; break; }
                    if (q.length < bestLen) { bestLen = q.length; bestObs = r; }
                }
                if (bestObs && bestLen >= 0) {
                    const q = pq[bestObs.observer.id] || (pq[bestObs.observer.id] = []);
                    q.push(rn); issued++; pro._obsT[rn] = Game.time;
                }
            } else {
                const obR = obsRooms.find(r => Game.map.getRoomLinearDistance(r.name, rn) <= 10);
                if (obR && obR.observer.observeRoom(rn) === OK) { issued++; pro._obsT[rn] = Game.time; }
            }
        }
        return issued;
    },

    // ── 目标与 donor 选择 ──
    observeRoomOnce(rn: string, obsRooms?: any[]): void {
        if (pro._obsT[rn] && Game.time - pro._obsT[rn] < 40) return;
        const obs: any[] = obsRooms || Object.values(Game.rooms).filter((r: any) => r && r.my && r.observer && r.observer.observeRoom);
        const pq: any = (global as any).StationObserver && (global as any).StationObserver.PriorityObserveRoomQueue;
        if (pq && !(typeof MIN_CPU !== "undefined" && MIN_CPU)) {
            for (const r of obs) {
                if (Game.map.getRoomLinearDistance(r.name, rn) > 10) continue;
                const q = pq[r.observer.id] || (pq[r.observer.id] = []);
                if (q.includes(rn)) { pro._obsT[rn] = Game.time; return; }
                if (q.length < 60) { q.push(rn); pro._obsT[rn] = Game.time; return; }
            }
            return;
        }
        for (const r of obs) {
            if (Game.map.getRoomLinearDistance(r.name, rn) <= 10 && r.observer.observeRoom(rn) === OK) {
                pro._obsT[rn] = Game.time; return;
            }
        }
    },

    refreshCandidates(ar: any): void {
        pro.recordVisibleOwners(ar);
        const legacy: any = (Memory as any).dismantleSTOwners || {};
        for (const k of Object.keys(legacy)) {
            if (!ar.owners[k] && legacy[k]) ar.owners[k] = { o: legacy[k].o, l: legacy[k].l || 0, t: Game.time };
        }
        const ownR8 = Object.values(Game.rooms).filter((r: any) => r && r.my && r.controller && r.controller.level >= 8).map((r: any) => r.name);
        if (!ownR8.length) return;
        const obsRooms: any[] = Object.values(Game.rooms).filter((r: any) => r && r.my && r.observer && r.observer.observeRoom);
        const M = Memory as any;
        const extra: string[] = Array.isArray(M.autoRaidInclude) ? M.autoRaidInclude : [];
        const nameSet = new Set<string>(DEFAULT_TARGETS.concat(extra));
        if (M.autoRaidAllNeighbors === true) {
            for (const anchor of ownR8) {
                for (let dx = -8; dx <= 8; dx++) for (let dy = -8; dy <= 8; dy++) {
                    if (!dx && !dy) continue;
                    const rn = offsetRoomName(anchor, dx, dy);
                    if (rn) nameSet.add(rn);
                }
            }
        }
        const found: { n: string; d: number }[] = [];
        for (const rn of nameSet) {
            if (ar.done[rn] || ar.skip[rn] || M.autoRaidSkip && M.autoRaidSkip[rn]) continue;
            const liveR: any = Game.rooms[rn];
            if (liveR && liveR.my) continue;
            const st = Game.map.getRoomStatus(rn);
            if (st && st.status && st.status !== "normal") continue;
            const e = ar.owners[rn];
            const includeForce = extra.includes(rn);
            if (!includeForce && (!e || !e.o || e.o === myName() || e.o === "Invader" || (e.l || 0) < 1)) {
                // 归属未知时顺手派 observer 观测，下轮拿到归属后再决定是否纳入
                if (!e || Game.time - (e.t || 0) > 20000) pro.observeRoomOnce(rn, obsRooms);
                continue;
            }
            if (e && Game.time - (e.t || 0) > 20000) pro.observeRoomOnce(rn, obsRooms);
            const d = Math.min(...ownR8.map(a => Game.map.getRoomLinearDistance(a, rn)));
            found.push({ n: rn, d });
        }
        found.sort((a, b) => a.d - b.d);
        ar.candidates = found.map(x => x.n);
    },

    stockIn(r: any, res: string): number {
        return ((r.storage && r.storage.store[res]) || 0) + (r.terminal && r.terminal.store[res] || 0);
    },

    hasBoostStock(r: any, kind: string): boolean {
        if (!r || !r.storage) return false;
        if (pro.stockIn(r, "XZHO2") < 300) return false;
        if (kind === "M") {
            return pro.stockIn(r, "XKHO2") >= 660 && pro.stockIn(r, "XLHO2") >= 360 && pro.stockIn(r, "XGHO2") >= 180;
        }
        return pro.stockIn(r, "XKH2O") >= 1200;
    },

    pickDonor(target: string, kind: string, ar: any): string | undefined {
        const donors = Object.values(Game.rooms)
            .filter((r: any) => r && r.my && r.controller && r.controller.level >= 8 && r.storage && r.spawn && r.spawn.length > 0 && r.lab && r.lab.length >= 4)
            .map((r: any) => ({ n: r.name, d: Game.map.getRoomLinearDistance(r.name, target), r }))
            .filter((x: any) => x.d <= 8 && pro.hasBoostStock(x.r, kind))
            .sort((a: any, b: any) => a.d - b.d);
        for (const x of donors) {
            const rt = pro.findSafeRoute(x.n, target);
            if (rt) return x.n;
            pro.queueUnknownRouteOwners(x.n, target, ar);
        }
        return undefined;
    },

    roomStats(room: any): any {
        const structs = typeof room.getStructures === "function" ? room.getStructures() : room.find(FIND_STRUCTURES);
        let killLeft = 0, towerLeft = 0, lab = 0, storage = 0, terminal = 0, lootCoverRam = 0;
        let allLootLeft = false, allLootAmt = 0, nonEnergyAmtSum = 0;
        for (const s of structs || []) {
            if (!s || s.my || !(s.hits > 0)) continue;
            if (KILL_TYPES.includes(s.structureType)) {
                killLeft++;
                if (s.structureType === STRUCTURE_TOWER) towerLeft++;
                continue;
            }
            if (s.structureType === STRUCTURE_LAB) lab++;
            else if (s.structureType === STRUCTURE_STORAGE) storage++;
            else if (s.structureType === STRUCTURE_TERMINAL) terminal++;
            if (LOOT_STORE_TYPES[s.structureType]) {
                if (hasRampOn(s.pos, room)) { lootCoverRam++; continue; }
                let sum = 0;
                for (const k of storeKeys(s.store)) {
                    const v = s.store[k] || 0;
                    sum += v;
                    if (k !== RESOURCE_ENERGY) nonEnergyAmtSum += v;
                }
                if (sum > 0) { allLootLeft = true; allLootAmt += sum; }
            }
        }
        for (const ru of (room.find(FIND_RUINS) || [])) {
            if (!ru.store) continue;
            let sum = 0;
            for (const k of storeKeys(ru.store)) sum += ru.store[k] || 0;
            if (sum > 0) { allLootLeft = true; allLootAmt += sum; }
        }
        for (const d of (room.find(FIND_DROPPED_RESOURCES) || [])) {
            if ((d.amount || 0) > 20) { allLootLeft = true; allLootAmt += d.amount; }
        }
        return { killLeft, towerLeft, lab, storage, terminal, prot: lab + storage + terminal, lootCoverRam, allLootLeft, allLootAmt, nonEnergyAmt: nonEnergyAmtSum, at: Game.time };
    },

    // ── 固定槽位强化准备（单一写入者，不打断忙着的准备小爬） ──
    fixedLabsFor(room: any, ar: any): any[] {
        room.memory.stationLab = room.memory.stationLab || {};
        const stMem = room.memory.stationLab;
        const saved = ar.fixedLabs[room.name] || [];
        let labs = saved.map((id: string) => Game.getObjectById(id)).filter((l: any) => l && l.structureType === STRUCTURE_LAB);
        if (labs.length < 4) {
            const poolIds = (stMem.otherLabs && stMem.otherLabs.length >= 4) ? stMem.otherLabs : room.lab.map((l: any) => l.id);
            labs = poolIds.map((id: string) => Game.getObjectById(id)).filter(Boolean).sort((a: any, b: any) => (a.id < b.id ? -1 : 1)).slice(0, 4);
            ar.fixedLabs[room.name] = labs.map((l: any) => l.id);
        }
        return labs;
    },

    prepareBoostLabs(room: any, boostMap: any, ar: any): void {
        if (!room || !room.storage) return;
        const labs = pro.fixedLabsFor(room, ar);
        const stMem = room.memory.stationLab;
        const bm: any = {};
        const jobs: any[] = [];
        for (const res of Object.keys(boostMap)) {
            if (res === RESOURCE_ENERGY || !(boostMap[res] > 0)) continue;
            const slot = BOOST_SLOT_OF[res];
            if (slot === undefined || !labs[slot]) continue;
            const lab = labs[slot];
            bm[res] = [lab.id];
            const targetAmt = Math.min(1800, Math.ceil(boostMap[res] / 30) * 30 + 120);
            const curAmt = lab.store[res] || 0;
            const mismatchAmt = (lab.mineralType && lab.mineralType !== res) ? (lab.store[lab.mineralType] || 0) : 0;
            const steps: any[] = [];
            if (mismatchAmt > 0) steps.push({ src: lab.id, dst: room.storage.id, res: lab.mineralType, left: mismatchAmt });
            if (targetAmt - curAmt >= 30 || mismatchAmt > 0) {
                const sObj = pro.srcWithStock(room, res, targetAmt);
                steps.push({ src: sObj.id, dst: lab.id, res, left: targetAmt });
            }
            const targetE = Math.min(2000, 700 + Math.ceil(targetAmt / 30) * 25);
            const eNeed = targetE - (lab.store.energy || 0);
            if (eNeed >= 100) {
                const eObj = pro.srcWithStock(room, RESOURCE_ENERGY, Math.min(1500, eNeed));
                steps.push({ src: eObj.id, dst: lab.id, res: RESOURCE_ENERGY, left: Math.min(1500, eNeed) });
            }
            if (steps.length) jobs.push(steps);
        }
        stMem.boostLabMap = bm;

        const prepKey = "_prepSpawnAt_" + room.name;
        const g: any = global as any;
        let allPrep = Object.values(Game.creeps).filter((c: any) => c.memory.role === ROLE_PREP && c.memory.roomName === room.name);
        let freePrep = allPrep.filter((c: any) => !c.spawning && c.store.getUsedCapacity() === 0
            && (!c.memory.arSteps || (c.memory.arStep || 0) >= c.memory.arSteps.length));
        if (freePrep.length < 2 && allPrep.length < 4 && Game.time - (g[prepKey] || -999) >= 50) {
            const b = Array(16).fill(CARRY).concat(Array(16).fill(MOVE));
            const cnt = Math.min(2, 4 - allPrep.length);
            for (let i = 0; i < cnt; i++) {
                (room as any).spawnFailure = false;
                StationHive.trySpawn(room, room.name, b, ROLE_PREP, []);
            }
            g[prepKey] = Game.time;
            allPrep = Object.values(Game.creeps).filter((c: any) => c.memory.role === ROLE_PREP && c.memory.roomName === room.name);
            freePrep = allPrep.filter((c: any) => !c.spawning && c.store.getUsedCapacity() === 0
                && (!c.memory.arSteps || (c.memory.arStep || 0) >= c.memory.arSteps.length));
        }
        for (let i = 0; i < Math.min(freePrep.length, jobs.length); i++) {
            const c: any = freePrep[i];
            c.memory.role = ROLE_PREP;
            c.memory.tasks = [{ taskName: "autoPrepWork" }];
            c.memory.arSteps = jobs[i].map((s: any) => Object.assign({}, s));
            c.memory.arStep = 0;
        }
    },

    srcWithStock(room: any, res: string, amt: number): any {
        const se = (room.storage && room.storage.store[res]) || 0;
        const te = (room.terminal && room.terminal.store[res]) || 0;
        if (se >= amt || !room.terminal || !te) return room.storage;
        return (te >= amt || se < te) ? room.terminal : room.storage;
    },

    spawnUnit(homeName: string, kind: string, target: string): string | null {
        const r: any = Game.rooms[homeName];
        if (!r || !r.my || !pro.hasBoostStock(r, kind)) return null;
        (r as any).spawnFailure = false;
        const isH = kind === "H";
        const root = {
            taskName: isH ? "autoRaidH" : "autoRaidM",
            regFun: "registerAutoRaid",
            targetRoom: target,
        };
        const tasks: any[] = [root];
        const boostMap = isH ? pro.getHaulerBoost() : pro.getDismantlerBoost();
        // 拉长单次强化窗口到 600 tick，避免多车同时出生时备料跟不上导致 200 tick 提前部分到期
        tasks.push({ taskName: "boostCreepBodyPart", regFun: "registerBoostCreep", data: Object.assign({}, boostMap), boostStart: Game.time, boostExpire: Game.time + 600 });
        const name = StationHive.trySpawn(r, r.name, isH ? pro.getHaulerBody() : pro.getDismantlerBody(), isH ? ROLE_H : ROLE_M, tasks);
        return name || null;
    },

    rootTaskOf(c: any, want?: string): any {
        const tasks = (c && c.memory && c.memory.tasks) || [];
        for (const t of tasks) {
            if (!t) continue;
            if (t.taskName === "autoRaidM" || t.taskName === "autoRaidH") {
                if (!want || t.taskName === want) return t;
            }
        }
        return undefined;
    },

    exec(): void {
        if ((Memory as any).autoRaidDisabled) return;
        if (Game.shard && Game.shard.name && Game.shard.name !== "shard3" && !(Memory as any).autoRaidShards?.includes?.(Game.shard.name)) return;
        const M = Memory as any;
        const ar = ensureMem();
        const skipAll = M.autoRaidSkip || {};

        // 硬范围白名单：即使 Memory 残留了非目标 active（如旧版本写入），立即作废并回收其单位
        if (ar.active && !pro.isAllowedTarget(ar.active.room)) ar.active = null;
        if (ar.candidates && ar.candidates.some((rn: string) => !pro.isAllowedTarget(rn))) ar.candidates = ar.candidates.filter((rn: string) => pro.isAllowedTarget(rn));
        const activeRoom = ar.active && ar.active.room;
        for (const name in Game.creeps) {
            const c: any = Game.creeps[name];
            const t0 = pro.rootTaskOf(c);
            if (!t0) continue;
            if ((t0.targetRoom !== activeRoom || !pro.isAllowedTarget(t0.targetRoom)) && !(c.memory.tasks || []).some((t: any) => t && t.taskName === "recycleCreep")) {
                if (!c.spawning) pro.sendRecycle(c);
            }
        }

        // 每 tick 捕获（observer 视野常只亮 1 tick），开销仅为遍历当前可见房
        pro.recordVisibleOwners(ar);
        if (Game.time % 5 !== 0 && !ar.active) return;

        // 强化中的单位每 30 tick 按自身兵种补一次固定 lab 槽位原料
        if (Game.time % 30 === 0) {
            const needs: { [dn: string]: { m: boolean; h: boolean } } = {};
            for (const name in Game.creeps) {
                const c: any = Game.creeps[name];
                const t0 = pro.rootTaskOf(c);
                if (!t0) continue;
                if (!(c.memory.tasks || []).some((t: any) => t && t.taskName === "boostCreepBodyPart")) continue;
                const dn = c.memory.roomName;
                if (!dn) continue;
                const rec = needs[dn] || (needs[dn] = { m: false, h: false });
                if (t0.taskName === "autoRaidM") rec.m = true;
                else rec.h = true;
            }
            for (const dn of Object.keys(needs)) {
                const room = Game.rooms[dn];
                if (!room || !room.my) continue;
                if (needs[dn].m) pro.prepareBoostLabs(room, pro.getDismantlerBoost(), ar);
                else if (needs[dn].h) pro.prepareBoostLabs(room, pro.getHaulerBoost(), ar);
            }
        }
        // loot 阶段每 45 tick 额外对当前活跃 donor 预补料，下一波出生即满 lab 可强化
        if (ar.active && ar.active.phase === "loot" && !ar.active.lootDone && Game.time % 45 === 0) {
            const donorRoom = Game.rooms[ar.active.donor];
            if (donorRoom && donorRoom.my) pro.prepareBoostLabs(donorRoom, pro.getHaulerBoost(), ar);
        }

        if (!ar.active) {
            if (Game.time % 200 === 0 || !ar.candidates.length) pro.refreshCandidates(ar);
            const Mskip = skipAll;
            let chosen: { room: string; donor: string } | null = null;
            for (const rn of ar.candidates) {
                if (!pro.isAllowedTarget(rn)) continue;
                if (ar.done[rn] || ar.skip[rn] || Mskip[rn]) continue;
                const nr = ar.noRoute[rn];
                if (nr && Game.time - nr.t < 30000 && nr.donorMiss) continue;
                const donor = pro.pickDonor(rn, "M", ar);
                if (!donor) { ar.noRoute[rn] = { t: Game.time, donorMiss: 1 }; continue; }
                pro.queueUnknownRouteOwners(donor, rn, ar);
                delete ar.noRoute[rn];
                chosen = { room: rn, donor };
                break;
            }
            if (!chosen) return;
            ar.active = {
                room: chosen.room,
                donor: chosen.donor,
                phase: "raid",
                phaseAt: Game.time,
                startedAt: Game.time,
                mNames: {},
                mLost: 0,
                lootDone: false,
                lootEmptySince: 0,
                danger: false,
            };
            pro.unbanRoom(chosen.room);
        }

        const st = ar.active;
        const targetRoom = st.room;
        pro.unbanRoom(targetRoom);
        if (skipAll[targetRoom] || ar.skip[targetRoom]) {
            st.retireAll = true;
        }

        const mUnits: any[] = [], hUnits: any[] = [];
        for (const name in Game.creeps) {
            const c: any = Game.creeps[name];
            const t0 = pro.rootTaskOf(c);
            if (!t0 || t0.targetRoom !== targetRoom) continue;
            if (t0.taskName === "autoRaidM") mUnits.push(c);
            else hUnits.push(c);
        }
        const activeM = mUnits.filter(c => !(c.memory.tasks || []).some((t: any) => t && t.taskName === "recycleCreep"));

        // M 死亡追踪（只在拆建阶段记损失；回收退役的 M 不计）
        st.mNames = st.mNames || {};
        const aliveMSet = new Set(mUnits.map(c => c.name));
        for (const u of mUnits) if (!st.mNames[u.name]) st.mNames[u.name] = { recy: false };
        for (const u of mUnits) {
            const isRec = (u.memory.tasks || []).some((t: any) => t && t.taskName === "recycleCreep");
            if (isRec) st.mNames[u.name].recy = true;
        }
        for (const n of Object.keys(st.mNames)) {
            if (!Game.creeps[n]) {
                if (!st.mNames[n].recy && st.phase === "raid") st.mLost = (st.mLost || 0) + 1;
                delete st.mNames[n];
            } else if (!aliveMSet.has(n)) {
                // cross room - still in Game.creeps so handled above
            }
        }

        const seen: any = Game.rooms[targetRoom];
        if (seen) {
            st.stats = pro.roomStats(seen);
            if (st.phase === "raid" && st.stats.killLeft === 0 && st.stats.lootCoverRam === 0) {
                st.phase = "loot";
                st.phaseAt = Game.time;
                st.lootDone = false;
                st.lootEmptySince = 0;
                st.danger = false;
            } else if (st.phase === "loot" && st.stats.towerLeft > 0) {
                st.danger = true;
            } else if (st.phase === "loot" && st.stats.towerLeft === 0 && st.danger) {
                st.danger = false;
            }
        }

        if (st.retireAll || (st.mLost || 0) >= 6) {
            for (const h of hUnits) h.memory.autoRetire = true;
            for (const m of mUnits) if (!m.spawning && !(m.memory.tasks || []).some((t: any) => t.taskName === "recycleCreep")) pro.sendRecycle(m);
            if (!hUnits.length && !mUnits.some((m: any) => !m.spawning)) {
                ar.skip[targetRoom] = ar.skip[targetRoom] || (st.mLost >= 6 ? "mLostRepeatedly" : "userSkip");
                ar.active = null;
            }
            return;
        }

        if (st.phase === "raid") {
            if (activeM.length === 0) {
                const donorName = pro.pickDonor(targetRoom, "M", ar) || st.donor;
                const donorRoom = Game.rooms[donorName];
                if (donorRoom && pro.hasBoostStock(donorRoom, "M") && pro.findSafeRoute(donorName, targetRoom)) {
                    st.donor = donorName;
                    const nm = pro.spawnUnit(donorName, "M", targetRoom);
                    if (nm) pro.prepareBoostLabs(donorRoom, pro.getDismantlerBoost(), ar);
                } else {
                    pro.pickDonor(targetRoom, "M", ar);
                }
            }
            return;
        }

        // loot 阶段：全部资源（含能量）清空持续 300 tick 后判定完成
        if (seen && st.stats) {
            if (!st.stats.allLootLeft) {
                if (!st.lootEmptySince) st.lootEmptySince = Game.time;
                if (Game.time - st.lootEmptySince > 300 && Game.time - st.phaseAt > 200) st.lootDone = true;
            } else {
                st.lootEmptySince = 0;
            }
        }
        // 无视野太久时由搬运自身在本地判定无货自退，兜底 30000 tick 超时强制收尾
        if (Game.time - st.phaseAt > 30000) st.lootDone = true;

        for (const h of hUnits) {
            if (st.lootDone || st.danger) {
                if (st.lootDone) h.memory.autoRetire = true;
                else h.memory.raidReturn = true;
            }
        }
        if (st.lootDone) {
            if (hUnits.length === 0) {
                ar.done[targetRoom] = { t: Game.time, dlv: ar.dlv[targetRoom] || 0 };
                ar.reports[targetRoom] = {
                    doneAt: Game.time, donor: st.donor,
                    deliveries: ar.dlv[targetRoom] || 0, mLost: st.mLost || 0,
                    final: st.stats || null,
                };
                ar.active = null;
            }
            return;
        }

        const allowH = pro.allowedHaulers();
        if (hUnits.length < allowH && !st.danger && (Game.time - (st.lastHSpawn || -999) >= 50 || hUnits.length === 0)) {
            let donorName = st.donor;
            let donorRoom = Game.rooms[donorName];
            if (!donorRoom || !pro.hasBoostStock(donorRoom, "H")) {
                const alt = pro.pickDonor(targetRoom, "H", ar);
                if (alt) { donorName = alt; donorRoom = Game.rooms[alt]; st.donorH = alt; }
            }
            if (donorRoom && pro.hasBoostStock(donorRoom, "H") && pro.findSafeRoute(donorName, targetRoom)) {
                const nm = pro.spawnUnit(donorName, "H", targetRoom);
                if (nm) {
                    st.lastHSpawn = Game.time;
                    pro.prepareBoostLabs(donorRoom, pro.getHaulerBoost(), ar);
                }
            }
        }
    },
};

(Creep.prototype as any).registerAutoRaid = function (this: any): void {
    const t0 = pro.rootTaskOf(this);
    if (t0 && t0.targetRoom) this.memory.targetRoom = t0.targetRoom;
};

(Creep.prototype as any).autoPrepWork = function (this: any): void {
    const steps = this.memory.arSteps || [], i = this.memory.arStep || 0;
    if (i >= steps.length) {
        this.memory.tasks = [];
        delete this.memory.arSteps; delete this.memory.arStep;
        return;
    }
    const s = steps[i];
    const keys = storeKeys(this.store);
    const wrongKey = keys.find(k => (this.store[k] || 0) > 0 && k !== s.res);
    if (wrongKey) {
        const hr = Game.rooms[this.memory.roomName];
        const st = hr && hr.storage;
        if (!st) { this.memory.arStep = i + 1; return; }
        if (!this.pos.isNearTo(st)) { this.moveTo(st, { range: 1, reusePath: 10 }); return; }
        this.transfer(st, wrongKey as ResourceConstant, Math.min((this.store as any)[wrongKey], st.store.getFreeCapacity(wrongKey as ResourceConstant)));
        return;
    }
    if (!s || !s.left || s.left <= 0) { this.memory.arStep = i + 1; return; }
    const mine = this.store[s.res] || 0;
    const dst: any = Game.getObjectById(s.dst), src: any = Game.getObjectById(s.src);
    if (!dst || !dst.store) { this.memory.arStep = i + 1; return; }
    if (mine > 0) {
        if (dst.structureType === STRUCTURE_LAB && dst.mineralType && dst.mineralType !== s.res && (dst.store[dst.mineralType] || 0) > 0) {
            this.memory.arStep = i + 1; return;
        }
        const amt = Math.min(mine, dst.store.getFreeCapacity(s.res), s.left);
        if (amt <= 0) { this.memory.arStep = i + 1; return; }
        if (!this.pos.isNearTo(dst)) { this.moveTo(dst, { range: 1, reusePath: 10 }); return; }
        const code = this.transfer(dst, s.res as any, amt);
        if (code === OK) { s.left -= amt; if (s.left <= 0) this.memory.arStep = i + 1; }
        else if (code !== ERR_TIRED && code !== ERR_BUSY) { this.memory.arStep = i + 1; }
        return;
    }
    if (!src || !src.store) { this.memory.arStep = i + 1; return; }
    const avail = src.store[s.res] || 0, free = this.store.getFreeCapacity();
    const wamt = Math.min(avail, free, s.left);
    if (wamt <= 0) { this.memory.arStep = i + 1; return; }
    if (!this.pos.isNearTo(src)) { this.moveTo(src, { range: 1, reusePath: 10 }); return; }
    this.withdraw(src, s.res as any, wamt);
};

(Creep.prototype as any).autoRaidM = function (this: any): void {
    const task = pro.rootTaskOf(this, "autoRaidM");
    if (!task) return pro.sendRecycle(this);
    if (this.hits < this.hitsMax && this.getActiveBodyparts(HEAL) > 0) this.heal(this);
    const targetRoom = task.targetRoom;
    const targetPos = new RoomPosition(25, 25, targetRoom);
    const curRoom = this.room.name;
    const dist = Game.map.getRoomLinearDistance(curRoom, targetRoom);

    if (curRoom === targetRoom && this.room.controller && this.room.controller.safeMode > 0) {
        if (this.ticksToLive !== undefined && this.ticksToLive < 250) return pro.sendRecycle(this);
        const ex: any = Game.map.describeExits(targetRoom) || {};
        for (const k of Object.keys(ex)) {
            const nb = ex[k];
            const st = Game.map.getRoomStatus(nb);
            if (st && st.status === "normal") {
                pro.safeMove(this, new RoomPosition(25, 25, nb), { range: 8, reusePath: 10 });
                return;
            }
        }
    }
    if (this.ticksToLive !== undefined && this.ticksToLive < Math.max(160, dist * 60 + 160)) return pro.sendRecycle(this);
    if (curRoom !== targetRoom || this.pos.isBorder()) {
        pro.safeMove(this, targetPos, { range: 5, reusePath: 10 });
        return;
    }

    const room = this.room;
    const structs = typeof room.getStructures === "function" ? room.getStructures() : room.find(FIND_STRUCTURES);
    const goal = pro.selectAutoRaidGoal(this, structs, (p: any) => structsAt(p, room));
    if (!goal) return pro.sendRecycle(this);

    let target = goal.target, wallOv = false;
    if (this.memory.arWallId) {
        const wt: any = Game.getObjectById(this.memory.arWallId);
        if (wt && (wt.structureType === STRUCTURE_RAMPART || wt.structureType === STRUCTURE_WALL) && wt.hits > 0 && !wt.my) {
            target = wt; wallOv = true;
        } else delete this.memory.arWallId;
    }
    if (!target || pro.isProtected(target) || !SHOOT_OK[target.structureType]) return;
    if (rangeTo(this.pos, target.pos) <= 3) {
        if (pro.canShootRaid(target, room)) { this.rangedAttack(target); this.memory.arStuck = 0; }
        return;
    }

    const code = this.moveTo(target.pos, { range: 3, reusePath: 5, maxRooms: 1 });
    const key = this.pos.x + ":" + this.pos.y;
    this.memory.arStuck = (this.memory.arLastP === key && !this.fatigue) ? (this.memory.arStuck || 0) + 1 : 0;
    this.memory.arLastP = key;
    const due = (this.memory.arWallT || 0) + 8 <= Game.time;
    if ((code === ERR_NO_PATH || this.memory.arStuck >= 6 || wallOv || goal.kind !== "kill") && due && typeof PathFinder !== "undefined" && PathFinder.search) {
        this.memory.arWallT = Game.time;
        const res = PathFinder.search(this.pos, { pos: goal.target.pos, range: 3 }, { maxRooms: 1, maxOps: 1500, roomCallback: terrainOnlyCostMatrix });
        const path = (res && res.path) || [];
        for (let i = 0; i < Math.min(path.length, 40); i++) {
            const p = path[i];
            if (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49) continue;
            const blk = structsAt(p, room).find((s: any) => s && !s.my && (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL) && s.hits > 0);
            if (blk) {
                if (wallOv && blk.id === target.id) {
                    if (this.memory.arStuck >= 12) { delete this.memory.arWallId; this.memory.arStuck = 0; }
                    break;
                }
                this.memory.arWallId = blk.id; this.memory.arStuck = 0;
                if (rangeTo(this.pos, blk.pos) <= 3) this.rangedAttack(blk);
                else this.moveTo(blk.pos, { range: 3, reusePath: 5, maxRooms: 1 });
                break;
            }
        }
    }
};

(Creep.prototype as any).autoRaidH = function (this: any): void {
    const task = pro.rootTaskOf(this, "autoRaidH");
    const home = Game.rooms[this.memory.roomName] || this.mainRoom();
    const targetRoom = task ? task.targetRoom : undefined;
    if (!home || !targetRoom) return pro.sendRecycle(this);

    const ar: any = (Memory as any).autoRaid;
    const gState = ar && ar.active && ar.active.room === targetRoom ? ar.active : undefined;
    if (gState && gState.lootDone) this.memory.autoRetire = true;

    const ld = this.store.getUsedCapacity();
    const curRoom = this.pos.roomName;
    const hDist = Game.map.getRoomLinearDistance(curRoom, home.name);

    if (this.memory.autoRetire && ld === 0) {
        if (curRoom !== home.name) {
            const homeAnchor: any = home.storage || home.terminal || home.controller;
            if (!homeAnchor) return;
            pro.safeMove(this, homeAnchor.pos, { range: 3, reusePath: 10 });
            return;
        }
        return pro.sendRecycle(this);
    }
    if (this.ticksToLive !== undefined && this.ticksToLive < Math.max(180, hDist * 70 + 200)) this.memory.autoRetire = true;
    if (this.memory.autoRetire && this.ticksToLive !== undefined && this.ticksToLive < Math.max(60, hDist * 70 + 100) && ld > 0) this.memory.raidReturn = true;

    if (ld > 0 && this.memory.autoRetire) this.memory.raidReturn = true;
    if (ld > 0 && this.store.getFreeCapacity() <= 20) this.memory.raidReturn = true;

    if (this.memory.raidReturn) {
        if (ld === 0) {
            this.memory.raidReturn = false;
            if (this.memory.hadCargo) {
                this.memory.hadCargo = false;
                if (ar && ar.active && ar.active.room === targetRoom) ar.dlv[targetRoom] = (ar.dlv[targetRoom] || 0) + 1;
            }
            if (this.memory.autoRetire) return pro.sendRecycle(this);
            return;
        }
        if (curRoom !== home.name) {
            const anchors: any[] = [home.storage, home.terminal].filter(Boolean);
            anchors.sort((a: any, b: any) => b.store.getFreeCapacity() - a.store.getFreeCapacity());
            const dest = anchors[0];
            if (!dest) return;
            pro.safeMove(this, dest.pos, { range: 1, reusePath: 10 });
            return;
        }
        const types = storeKeys(this.store);
        let bestD: any = null, bestR: string | null = null, bestFree = -1;
        for (const r of types) {
            const amt = this.store[r] || 0;
            if (amt <= 0) continue;
            for (const dest of ([home.storage, home.terminal].filter(Boolean) as any[])) {
                const fc = dest.store.getFreeCapacity(r as ResourceConstant);
                if (fc > bestFree) { bestFree = fc; bestR = r; bestD = dest; }
            }
        }
        if (!bestD || bestFree <= 0 || !bestR) return;
        if (!this.pos.isNearTo(bestD)) { this.moveTo(bestD, { range: 1, reusePath: 10 }); return; }
        this.transfer(bestD, bestR as ResourceConstant, Math.min((this.store as any)[bestR], bestD.store.getFreeCapacity(bestR as ResourceConstant)));
        return;
    }

    if (curRoom !== targetRoom || this.pos.isBorder()) {
        pro.safeMove(this, new RoomPosition(25, 25, targetRoom), { range: 6, reusePath: 10 });
        return;
    }

    const best = pro.selectLootCandidate(this);
    if (!best) {
        this.memory.lootIdle = (this.memory.lootIdle || 0) + 1;
        if (this.memory.lootIdle > 120 || (gState && gState.lootDone)) {
            this.memory.autoRetire = true;
            if (ld > 0) this.memory.raidReturn = true;
            else return pro.sendRecycle(this);
        }
        return;
    }
    this.memory.lootIdle = 0;
    if (this.pos.getRangeTo(best.obj.pos || best.obj) > 1) {
        this.moveTo(best.obj.pos || best.obj, { range: 1, reusePath: 10, maxRooms: 1 });
        return;
    }
    if (best.kind === "drop") {
        if (this.pickup(best.obj) === OK) this.memory.hadCargo = true;
    } else {
        const amt = Math.min(best.obj.store[best.res] || 0, this.store.getFreeCapacity());
        if (amt > 0 && this.withdraw(best.obj, best.res, amt) === OK) this.memory.hadCargo = true;
    }
    if (this.store.getFreeCapacity() <= 20) this.memory.raidReturn = true;
};

(global as any).StrategyAutoRaid = pro;

export { pro as strategyAutoRaid };
