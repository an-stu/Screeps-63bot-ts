// Remote mineral containers only. SK, market, energy and defense gates stay
// at the dispatch boundary. Never use this timing for owned-room containers.
export function mineralTrip(roomName: string, home: string): number {
    let trip = 0;
    for (const s of Object.values(Memory.rooms[roomName]?.stationSources || {}) as any[]) {
        if (s?.pathOriginRoom && s.pathOriginRoom !== home) continue;
        trip = Math.max(trip, s?.keeperTravelTime || s?.pathTime || 0);
    }
    return Math.ceil(trip || (Game.map.getRoomLinearDistance?.(home, roomName) || 1) * 50 + 25);
}

export function rebuildLead(trip: number, body: BodyPartConstant[], remaining: number): number {
    const count = (type: BodyPartConstant) => body.filter(p => p === type).length;
    const capacity = count(CARRY) * CARRY_CAPACITY;
    const build = count(WORK) * BUILD_POWER;
    if (!capacity || !build || !count(MOVE)) return 0;
    const loads = Math.ceil(remaining / capacity);
    const work = Math.ceil(remaining / build) + loads;
    // A builder carries its own fuel. Each trip except the last includes
    // a return leg. Budget another spawn when one lifetime cannot cover it.
    const travel = (2 * loads - 1) * trip;
    const lives = Math.max(1, Math.ceil((travel + work) / CREEP_LIFE_TIME));
    return travel + work + lives * body.length * CREEP_SPAWN_TIME + 100;
}

export function mineralRepairFuel(mineral: any, box: any, trip: number, work: number): number {
    if (!box?.hits || !mineral?.mineralAmount || !(work > 0)) return 0;
    const period = CONTAINER_DECAY_TIME;
    const first = box.ticksToDecay ?? period;
    const life = first + (Math.ceil(box.hits / CONTAINER_DECAY) - 1) * period;
    // Delay spending until the container needs a top-up within two round trips.
    // Re-evaluate every trip so mining interruptions and partial loads count.
    const reserve = 2 * trip + 100;
    const harvest = Math.ceil(mineral.mineralAmount / (work * HARVEST_MINERAL_POWER))
        * (EXTRACTOR_COOLDOWN + 1);
    if (life >= harvest + reserve || life > Math.max(1500, 2 * reserve)) return 0;
    const cycles = Math.max(0, Math.ceil((harvest + reserve - first) / period));
    const deficit = Math.min(box.hitsMax, cycles * CONTAINER_DECAY + 1) - box.hits;
    return Math.max(0, Math.ceil(deficit * REPAIR_COST));
}
