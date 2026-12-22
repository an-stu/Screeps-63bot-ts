/**
 * 资源调色板与资源分类树（原 helper_roomResource.js 顶部两个全局常量）。
 *
 * - RES_COLOR_MAP：资源名 -> 显示颜色，看板/HTML 报表共用；
 * - RES_TREE：按“基础/商品/LAB”分组的层级结构，用于旭日图。
 *
 * 两者由 helpers/roomResource.ts 同步挂到 global.RES_COLOR_MAP / global.RES_TREE。
 */
export const RES_COLOR_MAP: { [resource: string]: string } = {
    "empty": "rgba(0,0,0,0)",
    "energy": "rgb(255,242,0)",
    "battery": "rgb(255,242,0)",
    "Z": "rgb(247, 212, 146)",
    "L": "rgb(108, 240, 169)",
    "U": "rgb(76, 167, 229)",
    "K": "rgb(218, 107, 245)",
    "X": "rgb(255, 192, 203)",
    "G": "rgb(255,255,255)",
    "zynthium_bar": "rgb(247, 212, 146)",
    "lemergium_bar": "rgb(108, 240, 169)",
    "utrium_bar": "rgb(76, 167, 229)",
    "keanium_bar": "rgb(218, 107, 245)",
    "purifier": "rgb(255, 192, 203)",
    "ghodium_melt": "rgb(255,255,255)",
    "power": "rgb(224,90,90)",
    "ops": "rgb(224,90,90)",
    "composite": "#ccc",
    "crystal": "#ccc",
    "liquid": "#ccc",
    "device": "rgb(76, 167,229)",
    "circuit": "rgb(76, 167,229)",
    "microchip": "rgb(76, 167,229)",
    "transistor": "rgb(76, 167,229)",
    "switch": "rgb(76, 167,229)",
    "wire": "rgb(76, 167,229)",
    "silicon": "rgb(76, 167,229)",
    "machine": "rgb(247,212,146)",
    "hydraulics": "rgb(247,212,146)",
    "frame": "rgb(247,212,146)",
    "fixtures": "rgb(247,212,146)",
    "tube": "rgb(247,212,146)",
    "alloy": "rgb(247,212,146)",
    "metal": "rgb(247,212,146)",
    "essence": "rgb(218,107,245)",
    "emanation": "rgb(218,107,245)",
    "spirit": "rgb(218,107,245)",
    "extract": "rgb(218,107,245)",
    "concentrate": "rgb(218,107,245)",
    "condensate": "rgb(218,107,245)",
    "mist": "rgb(218,107,245)",
    "organism": "rgb(108,240,169)",
    "organoid": "rgb(108,240,169)",
    "muscle": "rgb(108,240,169)",
    "tissue": "rgb(108,240,169)",
    "phlegm": "rgb(108,240,169)",
    "cell": "rgb(108,240,169)",
    "biomass": "rgb(108,240,169)",
    "OH": "#ccc",
    "ZK": "#ccc",
    "UL": "#ccc",
    "UH": "rgb(76, 167,229)",
    "UH2O": "rgb(76, 167,229)",
    "XUH2O": "rgb(76, 167,229)",
    "UO": "rgb(76, 167,229)",
    "UHO2": "rgb(76, 167,229)",
    "XUHO2": "rgb(76, 167,229)",
    "ZH": "rgb(247,212,146)",
    "ZH2O": "rgb(247,212,146)",
    "XZH2O": "rgb(247,212,146)",
    "ZO": "rgb(247,212,146)",
    "ZHO2": "rgb(247,212,146)",
    "XZHO2": "rgb(247,212,146)",
    "KH": "rgb(218,107,245)",
    "KH2O": "rgb(218,107,245)",
    "XKH2O": "rgb(218,107,245)",
    "KO": "rgb(218,107,245)",
    "KHO2": "rgb(218,107,245)",
    "XKHO2": "rgb(218,107,245)",
    "LH": "rgb(108,240,169)",
    "LH2O": "rgb(108,240,169)",
    "XLH2O": "rgb(108,240,169)",
    "LO": "rgb(108,240,169)",
    "LHO2": "rgb(108,240,169)",
    "XLHO2": "rgb(108,240,169)",
    "GH": "rgb(255,255,255)",
    "GH2O": "rgb(255,255,255)",
    "XGH2O": "rgb(255,255,255)",
    "GO": "rgb(255,255,255)",
    "GHO2": "rgb(255,255,255)",
    "XGHO2": "rgb(255,255,255)",
    "H": "#ccc",
    "O": "#ccc",
    "oxidant": "#ccc",
    "reductant": "#ccc"
};

export const RES_TREE: { [group: string]: any } = {
    "POWER资源": {
        "POWER资源": [
            "power",
            "ops"
        ]
    },
    "基础资源": {
        "能量": [
            "energy",
            "battery"
        ],
        "原矿": [
            "U",
            "L",
            "K",
            "Z",
            "X",
            "O",
            "H",
            "G"
        ],
        "压缩": [
            "utrium_bar",
            "lemergium_bar",
            "keanium_bar",
            "zynthium_bar",
            "purifier",
            "oxidant",
            "reductant",
            "ghodium_melt"
        ]
    },
    "商品资源": {
        "无色": [
            "liquid",
            "crystal",
            "composite"
        ],
        "蓝色": [
            "silicon",
            "wire",
            "switch",
            "transistor",
            "microchip",
            "circuit",
            "device"
        ],
        "黄色": [
            "metal",
            "alloy",
            "tube",
            "fixtures",
            "frame",
            "hydraulics",
            "machine"
        ],
        "紫色": [
            "mist",
            "condensate",
            "concentrate",
            "extract",
            "spirit",
            "emanation",
            "essence"
        ],
        "绿色": [
            "biomass",
            "cell",
            "phlegm",
            "tissue",
            "muscle",
            "organoid",
            "organism"
        ]
    },
    "LAB资源": {
        "蓝色": [
            "UH",
            "UH2O",
            "XUH2O",
            "UO",
            "UHO2",
            "XUHO2"
        ],
        "黄色": [
            "ZH",
            "ZH2O",
            "XZH2O",
            "ZO",
            "ZHO2",
            "XZHO2"
        ],
        "紫色": [
            "KH",
            "KH2O",
            "XKH2O",
            "KO",
            "KHO2",
            "XKHO2"
        ],
        "绿色": [
            "LH",
            "LH2O",
            "XLH2O",
            "LO",
            "LHO2",
            "XLHO2"
        ],
        "白色": [
            "GH",
            "GH2O",
            "XGH2O",
            "GO",
            "GHO2",
            "XGHO2"
        ]
    },
    "empty": {
        "empty": [
            "empty"
        ]
    }
};
