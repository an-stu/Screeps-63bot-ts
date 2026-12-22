/**
 * 引擎对象原型扩展的类型声明。
 *
 * 这些方法由 src/prototypes/*.ts 以及各 station/strategy 模块在运行时挂到
 * Screeps 引擎对象上，集中声明在这里供类型检查与查阅。
 */

/** Store 扩展（src/prototypes/store.ts），合并到 StoreBase。 */
interface StoreBase<POSSIBLE_RESOURCES extends ResourceConstant, UNLIMITED_STORE extends boolean> {
    /** 是否为空。 */
    isEmpty(): boolean;
    /** 是否已满（按 energy 计算）。 */
    isFull(): boolean;
    /** lab 中除 energy 外的反应物/产物是否为 0。 */
    getLabReactionEmpty(): boolean;
    /** lab 中除 energy 外的资源总量。 */
    getLabReactionCnt(): number;
    /** lab 中除 energy 外的第一种资源。 */
    getLabReactionResType(): string | undefined;
    /** 所有大于 0 的资源类型。 */
    getResTypeList(): string[];
    /** 所有资源总量。 */
    getAllResTypeCount(): number;
    /** 按数量升序的资源类型。 */
    getLessResTypes(): string[];
    /** 按数量升序、排除 energy 的资源类型。 */
    getLessResTypesExceptEnergy(): string[];
}

/** terminal.send 的幂等包装（src/prototypes/store.ts）。 */
interface StructureTerminal {
    /** 原始 send 引用，仅由包装器使用。 */
    $send?: (...args: any[]) => number;
    /** 本 tick 是否已经发过货。 */
    _send?: boolean;
}

/** Flag 命名约定扩展（src/prototypes/flag.ts）。 */
interface Flag {
    getRoomName(index?: number): string | undefined;
    getRoom(index?: number): Room | undefined;
    getPrefix(): string;
    getCrossShardParams(): string[];
    getNameSplit(): string[];
    setPositionNextTick(pos: any): void;
    hasOps(ops: string): boolean;
    toShard(): string | undefined;
}

/**
 * Room 的结构缓存属性（src/core/structureCache.ts）。
 * 单数建筑是对象，复数建筑是数组。
 */
interface Room {
    spawn: StructureSpawn[];
    extension: StructureExtension[];
    container: StructureContainer[];
    link: StructureLink[];
    tower: StructureTower[];
    lab: StructureLab[];
    rampart: StructureRampart[];
    road: Structure[];
    wall: Structure[];
    constructionSite: ConstructionSite[];
    source: Source[];
    mineral?: Mineral;
    deposit: any[];
    powerBank: any[];
    powerSpawn?: StructurePowerSpawn;
    extractor?: StructureExtractor;
    nuker?: StructureNuker;
    observer?: StructureObserver;
    keeperLair: any[];
    portal: any[];
    invaderCore?: any;

    /** 本房 creep 列表操作（src/prototypes/room.ts）。 */
    setCreepsList(list?: Creep[]): void;
    creeps(role?: string, spawned?: boolean): Creep[];
    setFlagList(list?: Flag[]): void;
    flags(prefix?: string): Flag[];
    /** 同 tick 的搬运目标去重表（creep 侧登记、station 侧消费）。 */
    used?: { [id: string]: any };

    /** 每 tick 的临时字段（Room 对象每 tick 重建，无需持久化）。 */
    hiveEnergySending?: number;
    hiveEnergySendingUsed?: { [id: string]: any };
    _hiveTargetsCache?: any[];
    currentEnergyAvailable?: number;
    spawnedMap?: { [spawnId: string]: any };
    dropUsed?: { [id: string]: any };
    _carryFactory?: boolean;
    spawnFailure?: boolean;
    _roadContainerWorkTiles?: Set<number>;
    /** 本 tick 主房已有道路格集合（sources_pro2 捷径判定用）。 */
    _outerShortcutRoadTiles?: Set<string>;
    getHostileCreeps(): Creep[];
    getHostileStructures(): Structure[];
    hashCode(): number;
    isDownGrade(): boolean | undefined;
    getEnergyCapacityAvailable(): number;
    getEnergyAvailable(): number;
    randomPosition(): RoomPosition;
    findUnWalkAbleStructures(): Structure[];
}

/** RoomPosition 扩展（src/prototypes/roomPosition.ts）。 */
interface RoomPosition {
    nearPos(range?: number): RoomPosition[];
    borderNextPos(): RoomPosition;
    getBorderDirect(): number;
    isBorder(): boolean;
    walkable(withCreep?: boolean, rampartOwnerUserName?: string | null): boolean;
    isTerrainWall(): boolean;
    walkableAroundCnt(withCreep?: boolean): number;
    getRoomCoordinate(): { x: number; y: number };
    isCrossRoomNearTo(other: any): boolean;
    crossRoomGetRangeTo(other: any): number;
    crossRoomSubPos(other: any): { x: number; y: number };
    getDirectPos(direction: number): RoomPosition;
    $createFlag?: any;
    coverRampart(): StructureRampart | undefined;
    hashCode(): number;
}

/** creep 任务栈、通用动作与战斗估算（src/prototypes/creep.ts）。 */
interface Creep {
    registerStationBuild(): void;
    addTask(tasks: any | any[]): this;
    popTask(): this;
    execLastTask(): this;
    mainRoom(): Room;
    lastTaskObj(): any;
    goTo(target?: any): void;

    sayHeadTask(): void;
    sayLastTask(): void;
    execRegFun(): void;
    lastTask(): any;
    headTask(): any;
    headTaskObj(): any;
    headTaskFlag(): any;
    addTaskAndExec(task: any): this;
    isFree(): boolean;
    getPartCnt(bodyPart: string): number;
    getUnBoostPartCnt(bodyPart: string): number;
    scouterToRoom(): any;
    claimRoute(): any;
    claimRoom(): void;
    goToPop(): void;
    goToNearPop(): void;
    storeEmpty(): boolean;
    storeContainsEnergyOtherResType(): boolean;
    dismantleAtPos(): void;
    storeUsed(): number;
    storeFull(): boolean;
    freeCapacity(): number;
    registerUsed(): void;
    pickupRes(): void;
    carryRes(): void;
    carryEnergyAuto(): void;
    fillRes(): void;
    buildConst(): void;
    repairFreshRampart(): void;
    fillAllTask(): void;
    fillAllMainRoomStorage(): void;
    fillAll(target: any): void;
    carryAllTask(): void;
    carryAll(target: any, register?: string): void;
    suicideTask(): void;
    needUnBoost(): number;
    recycleCreep(): void;
    autoHeal(): void;
    getHitsNextTick(damage: number): number;
    getRealDamage(): number;
    possiblePartTypeDamage(bodyType: string, dis?: number, massAttack?: boolean, checkHits?: boolean): number;
    possibleRangeDamage(dis?: number, massAttack?: boolean, checkHits?: boolean): number;
    possibleAttackDamage(dis?: number, checkHits?: boolean): number;
    possibleWorkDamage(dis?: number, checkHits?: boolean): number;
    possibleHealDamage(dis?: number, rangeHeal?: boolean, checkHits?: any): number;
    possibleDamage(usedWork?: boolean, dis?: number, massAttack?: boolean, checkHits?: boolean): number;
    possibleHealHoldRealDamage(healDamage: number, checkHits?: boolean): number;
    possibleDamageHeedRealHeal(damage: number, checkHits?: any): number;
    possibleHealWithToughDamage(checkHits?: boolean): number;
    moveOuterBorder(nearPosOrObject?: any, retry?: boolean): void;
    fillPowerSpawnContinuous(): void;
    posWalkAble(pos: RoomPosition, withCreep?: boolean): boolean;
    touchAbleNTickInRange(objOrPos: any, tick: number, range?: number, plainCost?: number): boolean;

    /** 塔补能登记（src/stations/tower.ts）。 */
    registerTowerCarryInRoom(): void;

    /** hive 送能链（src/stations/hive.ts）。 */
    registerStationHiveCarryInRoom(): void;
    fillHive(): void;

    /** GCL 房（src/strategies/gclRoom.ts）。 */
    RegisterGCLCenterCarrier(): void;
    GCLCenterCarrier(): void;
    RegisterGCLClaim(): void;
    GCLClaim(): void;
    RegisterGCLUpgraderNoStorage(): void;
    GCLUpgraderNoStorage(): void;
    RegisterGCLCarrier(): void;
    GCLCarrier(): void;

    /** 跨片贸易（src/strategies/tradeCrossShard.ts）。 */
    moveCrossShardByRoomName(): void;
    tradeCarryFull(): void;
    tradeResourceCrossShard(): void;

    /** 已退役 raL1 视野哨角色的遗留任务清理（src/prototypes/creep.ts）。 */
    raL1Watch(): any;

    /** 近战主防（src/strategies/meleeDefense.ts / meleeDefenseLegacy.ts）。 */
    holdMeleeSentry(): void;
    holdW31Sentry(): void;

    /** deposit 守卫（src/strategies/deposits.ts）。 */
    depositDefender(): void;
    depositRangedGuard(): void;

    /** 外围 Invader 侦察爬（src/strategies/outerInvaderDefense.ts）。 */
    outerInvaderScout(): any;

    /** 闲聊“唱歌”（src/strategies/chat.ts）。 */
    randomSay(chance: number): void;

    /** 跨片援建（src/strategies/buildCrossShard.ts）。 */
    buildCrossShardRoom(): void;

    /** 跨片搬运（src/strategies/crossShardHaul.ts）。 */
    crossShardHaulRestock(): void;
    crossShardHaulDeliver(): void;
    crossShardHaulReturn(): void;
    crossShardHaulRetire(): void;

    /** deposit 采集（src/strategies/deposits.ts）。 */
    registerHarvestDepositCarrier(): void;
    registerHarvestDeposit(): void;
    concatDeposit(): void;
    harvestDeposit(): void;
    carryDeposit(): void;

    /** 打房专队（src/strategies/warAttackRoom.ts）。 */
    attackRoom(): void;

    /** 低等级房运营（src/strategies/lowLevel.ts）。 */
    lowLevelDefense(): void;

    /** raL1 攻城队（src/strategies/teamRaL1.ts）。 */
    registerRaL1(): void;
    raL1(): void;
    registerCrossShardGarrison(): void;
    crossShardGarrison(): void;
    crossShardGarrisonScout(): void;

    /** 两人小队（src/strategies/atkL2.ts）。 */
    registerAtk2(): void;
    registerHeal2(): void;
    heal2(): void;
    attack2(): void;

    /** 清扫建造（src/strategies/cleanBuild.ts）。 */
    registerCleanBuild(): void;
    cleanBuild(): void;
    collectStructEnergy(): void;
    renewWithEnergy(): void;
    upgradeWithEnergy(): void;

    /** NPC 车队（src/strategies/npcConvoy.ts）。 */
    npcConvoyIntercept(): void;
    npcConvoySalvage(): void;
    npcConvoySalvageLocal(): void;

    /** 资源平衡（src/strategies/resourceBalance.ts）。 */
    registerBalanceTerminalResource(): void;
    balanceTerminalResource(): any;
    roomStorageEmpty(): void;

    /** 能量银行（src/strategies/powerBank.ts）。 */
    registerAttackerPB(): void;
    registerHealerPB(): void;
    registerCarrierPB(): void;
    AttackerPB(): any;
    HealerPB(): any;
    PBAttackBorder(): void;
    carrierPB(): any;

    /** 防守队（src/strategies/warDefenseCore.ts）。 */
    registerDefenseAttacker(): void;
    registerDefenseHealer(): void;
    defenseAttacker(): void;
    defenseHealer(): void;

    /** 战争小队基础（src/strategies/warTeamCore.ts）。 */
    doNothing(): void;
    registerFlag1t(): void;

    /** raL6 跨片守点（src/strategies/raL6.ts）。 */
    raL6Keeper(): void;

    /** 最小房运营（src/strategies/minSizeRoom.ts）。 */
    registerMinRoom(): void;
    minRoom(): void;
    minRoomRecycleCreep(): void;
    minRoomUpgrade(): void;
    minRoomHarvest(): void;
    minRoomAutoBuild(): any;
    minRoomAutoPick(): any;

    /** powerCreep 作战（src/strategies/warPowerCreepOperator.ts）。 */
    registerHealerPowerCreep(): void;
    healerPowerCreep(): void;
    registerOpsCarrier(): void;
    opsCarrier(): void;
    registerDisableController(): void;
    disableController(): void;

    /** 过道防御（src/strategies/defenserHighWay.ts）。 */
    registerDefenseHighWay(): void;
    defenseHighWay(): void;

    /** 掠夺链（src/strategies/pillage.ts）。 */
    registerPillage(): void;
    pillage(): void;

    /** 堵房链（src/strategies/blockRoom.ts）。 */
    registerBlockRoom(): void;
    registerBlockRoom2(): void;
    BlockRoom(): void;

    /** 侦察链（src/strategies/scouter.ts）。 */
    registerMoveTo(): void;
    moveto(): void;

    /** 矿点链（src/stations/sources.ts）。 */
    registerStationSources(): void;
    registerStationSourcesCarryInRoom(): void;
    concatStationSources(): void;
    harvestEnergyOuterKeeper(): void;
    harvestMineralOuterKeeper(): void;
    harvestMineralOuterCarry(): void;
    buildOuterMineralContainer(): void;
    harvestEnergyKeeper(): void;
    harvestEnergy(): void;
    outerOccupy(): void;
    reserveOuterHar(): void;
    registerStationSourcesCarryOutRoom(): void;
    coreBuster(): void;
    outerDefense(): void;
    registerStationSourcesDefenseOutRoom(): void;
    harvestEnergyOuterCarryRoadBuilder(): void;
    harvestEnergyOuterCarry(): void;

    /** 升级链（src/stations/upgrade.ts）。 */
    registerStationUpgrade(): void;
    unregisterStationUpgrade(): void;
    concatStationUpgrade(): void;
    registerStationUpgradeCarryInRoom(): void;
    upgrade(): void;
    upgradeKeeper(): void;

    /** 防守链（src/stations/defense.ts）。 */
    repairWall(): void;

    /** 实验室链（src/stations/lab.ts）。 */
    registerStationLabCarry(): void;
    registerBoostCreep(): void;
    boostCreepBodyPart(): void;
    registerCarryBoostRes(): void;
    registerUnboostCreep(): void;
    UnboostCreepBodyPart(): void;

    /** 工厂链（src/stations/factory.ts）。 */
    registerFactoryCarry(): void;

    /** 搬运链（src/stations/carry.ts）。 */
    registerStationCarryDrop(): void;

    /** 矿物链（src/stations/mineral.ts）。 */
    registerStationMineral(): void;
    registerStationMineralCarryInRoom(): void;
    concatStationMineral(): void;
    harvestMineralKeeper(): void;

    /** 跨 shard 路径状态机（src/managers/crossShard.ts）。 */
    moveCrossShardByPath(): void;
    notifyClaimDone(flagName?: string, flagShard?: string): void;
    submitCrossShardCreepMemory(toShard: string): void;
    testStart(): void;
    testEnd(): void;

    /** 原始 heal 引用（heal 被包装后保留）。 */
    $heal?: (...args: any[]) => number;
}

/** PowerCreep 技能入口（src/prototypes/powerCreep.ts）。 */
interface PowerCreep {
    /** 作战 PC（src/strategies/warPowerCreepOperator.ts）。 */
    renewFlagRoom(): void;
    getRoomFullOps(): void;
    registerPowerCreepAttacker(): void;
    powerCreepAttacker(): void;

    addTask(tasks: any | any[]): this;
    isFree(): boolean;
    storeEmpty(): boolean;
    storeUsed(): number;
    storeFull(): boolean;
    freeCapacity(): number;
    lastTask(): any;
    headTask(): any;
    popTask(): this;
    execLastTask(): void;
    mainRoom(): Room;
    lastTaskObj(): any;
    goTo(target?: any): void;

    spawnPowerCreep(powerSpawn: StructurePowerSpawn, role: string, roomName: string): number;
    needRenewInRoom(): boolean;
    addRenewMainRoomTask(): void;
    renewMainRoom(): void;
    serviceReliefSpawn(room: Room): boolean;

    needOpSource(): Source | false;
    OpSource(): void;
    storageOnCapacityCliff(): boolean;
    needOpStorage(storage: StructureStorage | undefined): StructureStorage | false;
    OpStorage(): void;
    hasPBInRoom(room: Room): boolean;
    needOpSpawn(): StructureSpawn | false;
    OpSpawn(): void;
    needOpTower(): StructureTower | false;
    OpTower(): void;
    needSaveOps(): boolean | undefined;
    saveRoomOps(): void;
    needGenerateOps(): boolean;
    generateOps(): number;
    needGetOps(): boolean;
    getRoomOps(): void;
    roomPowerEnable(): void;
    needOpPowerSpawn(): any;
    OpPowerSpawn(): void;
    OpFactory(): void;
    needOpExt(): any;
    OpExt(): void;
    needOpLab(): any;
    OpLab(): void;
    needOpMineral(): any;
    OpMineral(): void;
}
