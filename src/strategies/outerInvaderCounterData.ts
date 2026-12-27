/**
 * vlab 私服实测验证的外矿 Invader 反击库数据（自动生成，勿手改）。
 * OIP_EXACT_MAP：精确组成签名（按 u.a/u.r/u.h/u.m/workCount 与每部件强化排序串拼接）直接命中的已验证方案，
 * 主方案经 Stage A 3/3 + Stage B 4/4 共 7 组独立站位/地形验证；后续 recipes 为该形式的其它实测备选。
 * OIP_RECIPES / OIP_BUCKET_CHOICES：未命中精确签名的新组成退回对应威胁桶的实测候选序列。
 */

export const OIP_RECIPES: { key: string; kind: "ranged" | "melee"; segs: [string, number, string | null][]; rounds: number }[] = [
    { key: "rcv4-r3_10m0", kind: "ranged", segs: [["move",12,null],["heal",2,"XLHO2"],["ranged_attack",10,"XKHO2"]], rounds: 60 },
    { key: "rcv4-r3_10a", kind: "ranged", segs: [["move",14,null],["heal",2,"XLHO2"],["ranged_attack",10,"XKHO2"]], rounds: 60 },
    { key: "rcv4-r3_12a", kind: "ranged", segs: [["move",15,null],["heal",2,"XLHO2"],["ranged_attack",12,"XKHO2"]], rounds: 60 },
    { key: "rcv4-r2_14", kind: "ranged", segs: [["move",19,null],["heal",3,"LHO2"],["ranged_attack",14,"KHO2"]], rounds: 60 },
    { key: "rcv4-r1_20", kind: "ranged", segs: [["move",23,null],["heal",3,"LO"],["ranged_attack",20,"KO"]], rounds: 60 },
    { key: "rcv4-ru_22", kind: "ranged", segs: [["move",25,null],["heal",3,null],["ranged_attack",22,null]], rounds: 60 },
    { key: "rcv4-r3_14b", kind: "ranged", segs: [["move",18,null],["heal",2,"XLHO2"],["ranged_attack",14,"XKHO2"]], rounds: 60 },
    { key: "rcv4-r3_16p", kind: "ranged", segs: [["move",18,null],["heal",2,"XLHO2"],["ranged_attack",16,"XKHO2"]], rounds: 60 },
    { key: "rcv4-r2_20", kind: "ranged", segs: [["move",24,null],["heal",4,"LHO2"],["ranged_attack",20,"KHO2"]], rounds: 60 },
    { key: "rcv4-m3_8", kind: "melee", segs: [["move",10,null],["heal",2,"XLHO2"],["attack",8,"XUH2O"]], rounds: 60 },
    { key: "rcv4-m3_10t", kind: "melee", segs: [["tough",2,"XGHO2"],["move",14,null],["heal",2,"XLHO2"],["attack",10,"XUH2O"]], rounds: 60 },
    { key: "rcv4-m2_12", kind: "melee", segs: [["move",14,null],["heal",2,"LHO2"],["attack",12,"UH2O"]], rounds: 60 },
    { key: "rcv4-m1_16", kind: "melee", segs: [["move",19,null],["heal",3,"LO"],["attack",16,"UH"]], rounds: 60 },
    { key: "rcv4-mu_22", kind: "melee", segs: [["move",25,null],["heal",3,null],["attack",22,null]], rounds: 60 },
    { key: "rcv4-m3_8t", kind: "melee", segs: [["tough",2,"XGHO2"],["move",12,null],["heal",2,"XLHO2"],["attack",8,"XUH2O"]], rounds: 60 },
];

export const OIP_BUCKET_CHOICES: number[][] = [
    [0, 1, 2, 3, 4, 5], // bucket 0
    [0, 1, 3, 5, 2, 4], // bucket 1
    [2, 6, 7, 4, 8, 5], // bucket 2
    [0, 1, 2, 3, 4, 5], // bucket 3
    [0, 1, 2, 4, 3, 5], // bucket 4
    [2, 6, 7, 4, 8, 5], // bucket 5
    [2, 6, 3, 7, 4, 5], // bucket 6
    [6, 3, 7, 4, 2, 5], // bucket 7
    [2, 6, 7, 8, 4, 5], // bucket 8
    [6, 7, 2, 3, 4, 5], // bucket 9
    [6, 7, 3, 2, 4], // bucket 10
    [6, 7, 8, 2, 4, 5], // bucket 11
    [9, 10, 11, 12, 13, 14], // bucket 12
    [14, 10, 9, 12, 11, 13], // bucket 13
    [14, 11, 12, 13, 9, 10], // bucket 14
    [9, 14, 10, 11, 13, 12], // bucket 15
    [14, 10, 9, 11, 12, 13], // bucket 16
    [14, 11, 10, 12, 9, 13], // bucket 17
    [14, 10, 11, 7, 12, 13], // bucket 18
    [10, 7, 14, 11, 13], // bucket 19
    [10, 11, 7, 12, 13, 14], // bucket 20
    [14, 10, 11, 12, 7, 13], // bucket 21
    [14, 7, 10, 11, 12, 13], // bucket 22
    [10, 7, 14, 11, 12, 13], // bucket 23
];

export const OIP_EXACT_MAP: { sig: string; recipes: number[] }[] = [
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2", recipes: [14, 2, 3, 7, 4, 5] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [2, 7] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:|5:0:0:5:0:|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [7, 11, 12] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:5:0:5:0:", recipes: [14, 2, 3, 7, 4] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [14, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|5:0:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O", recipes: [14, 11, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [9, 14, 11, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [2, 3, 7, 4] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:3:0:5:0:|3:2:0:5:0:|3:2:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+ranged_attack:KHO2+ranged_attack:KHO2|5:0:0:5:0:", recipes: [14, 7] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:5:0:5:0:|0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|3:2:0:5:0:|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [7] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|3:2:0:5:0:|3:2:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+ranged_attack:KHO2+ranged_attack:KHO2", recipes: [9, 14, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|5:0:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O", recipes: [9, 14, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:LO+heal:LO+heal:LO+heal:LO+heal:LO|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2|0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|4:0:0:4:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+tough:GHO2+tough:GHO2", recipes: [2] },
    { sig: "0:0:5:5:0:heal:LO+heal:LO+heal:LO+heal:LO+heal:LO|1:1:0:5:1:", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2", recipes: [14, 2, 3, 7, 4, 5] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2", recipes: [14, 2, 3, 7, 4, 5] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:5:0:5:0:", recipes: [7] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:5:0:5:0:|0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2", recipes: [7, 14] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|5:0:0:5:0:", recipes: [9, 11, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:", recipes: [3, 7] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [7] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [14, 2, 3, 4] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:|3:2:0:5:0:|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [11, 7, 12] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [3, 7, 4] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|3:2:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+ranged_attack:KHO2+ranged_attack:KHO2", recipes: [9, 14, 11, 7, 12, 13] },
    { sig: "0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [9, 14, 11, 7, 12, 13] },
    { sig: "0:0:5:5:0:|0:0:5:5:0:", recipes: [14, 2, 6, 3, 4, 5] },
    { sig: "0:0:5:5:0:|0:0:5:5:0:heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2+heal:LHO2|0:3:0:5:0:|0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2", recipes: [2, 3, 7, 4] },
    { sig: "0:0:5:5:0:|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2", recipes: [9, 14, 14, 11, 7, 12, 13] },
    { sig: "0:0:5:5:0:|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|3:2:0:5:0:|3:2:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+ranged_attack:KHO2+ranged_attack:KHO2", recipes: [14, 9, 7, 12, 13] },
    { sig: "0:0:5:5:0:|0:0:5:5:0:|0:0:5:5:0:heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2+heal:XLHO2|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2", recipes: [2, 3, 4] },
    { sig: "0:0:5:5:0:|0:0:5:5:0:|0:0:5:5:0:|4:0:0:4:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+tough:GHO2+tough:GHO2", recipes: [11, 14, 7, 12, 13] },
    { sig: "0:0:5:5:0:|0:3:0:5:0:|5:0:0:5:0:|5:0:0:5:0:", recipes: [9, 14, 14, 2] },
    { sig: "0:0:5:5:0:|1:1:0:5:1:", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "0:0:5:5:0:|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "0:0:5:5:0:|5:0:0:5:0:|5:0:0:5:0:", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "0:3:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+tough:GO+tough:GO|1:1:0:5:1:", recipes: [14, 11, 2, 12] },
    { sig: "0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2", recipes: [14, 2, 6, 3, 4, 5] },
    { sig: "0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2|0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|3:2:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+ranged_attack:KHO2+ranged_attack:KHO2|5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [2, 9] },
    { sig: "0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2|0:5:0:5:0:|0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [2, 9] },
    { sig: "0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+tough:XGHO2+tough:XGHO2|0:5:0:5:0:|0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [2, 9] },
    { sig: "0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2|0:3:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2|5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [2, 9] },
    { sig: "0:3:0:5:0:|0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [2, 9] },
    { sig: "0:3:0:5:0:|3:2:0:5:0:|3:2:0:5:0:", recipes: [14, 9, 11, 2, 12] },
    { sig: "0:5:0:5:0:", recipes: [2, 14, 6, 3, 4, 5] },
    { sig: "0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [2, 6, 3, 4, 5] },
    { sig: "0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|4:0:0:4:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+tough:GHO2+tough:GHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [2, 14] },
    { sig: "0:5:0:5:0:ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2+ranged_attack:KHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [2] },
    { sig: "0:5:0:5:0:ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO+ranged_attack:KO|4:0:0:4:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+tough:GHO2+tough:GHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [2] },
    { sig: "0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2|0:5:0:5:0:ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2+ranged_attack:XKHO2", recipes: [2, 6, 4, 5] },
    { sig: "0:5:0:5:0:|0:5:0:5:0:|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [2, 9] },
    { sig: "0:5:0:5:0:|3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|4:0:0:4:0:attack:UH2O+attack:UH2O+attack:UH2O+attack:UH2O+tough:GHO2+tough:GHO2|5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [2] },
    { sig: "1:1:0:5:1:", recipes: [2, 14, 12, 13] },
    { sig: "1:1:0:5:1:attack:UH+ranged_attack:KO+tough:GO+tough:GO+work:ZH", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "3:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+tough:XGHO2+tough:XGHO2|3:2:0:5:0:attack:UH2O+attack:UH2O+attack:UH2O+ranged_attack:KHO2+ranged_attack:KHO2|5:0:0:5:0:attack:UH+attack:UH+attack:UH+attack:UH+attack:UH", recipes: [14, 11, 2, 12] },
    { sig: "3:2:0:5:0:", recipes: [9, 14, 11, 2, 12, 13] },
    { sig: "5:0:0:5:0:", recipes: [14, 9, 11, 12] },
    { sig: "5:0:0:5:0:attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O+attack:XUH2O", recipes: [14, 9, 2, 12, 13] },
    { sig: "5:0:0:5:0:|5:0:0:5:0:", recipes: [9, 14, 11, 2, 12, 13] },
];
