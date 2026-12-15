/**
 * 房间资源看板（原 modules/helper_roomResource.js，global.HelperRoomResource）。
 *
 * 提供两个控制台报表：
 *   HelperRoomResource.showRoomRes();  // 逐房资源条 + 悬浮明细
 *   HelperRoomResource.showAllRes();   // 全账户资源总表（按品类分组）
 *
 * 输出的是游戏控制台 HTML（依赖 logUnsafe）；资源颜色与分类树在
 * src/data/resourcePalette.ts。
 */
import { RES_COLOR_MAP, RES_TREE } from "../data/resourcePalette";

/** 资源 -> 数量。 */
interface ResourceMap { [resource: string]: number }

/** 控制台安全输出：不支持 HTML 时退化为纯文本。 */
function printRichHtml(html: string): void {
    if (typeof console.logUnsafe == "function") console.logUnsafe(html);
    else Logger.log("RoomRes", String(html).replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
}

/** 单房资源占比条（按数量降序拼接 SVG rect）。 */
const roomResSvg = (res: ResourceMap, allCnt: number, len: number): string => {
    const entries = Object.entries(res).sort((a, b) => b[1] - a[1]);
    let left = 0;
    const svgs = entries.map(e => {
        if (e[0] === "empty") return "";
        const t = `<rect x="${left / allCnt * len}" width="${e[1] / allCnt * len}" height="8" fill="${RES_COLOR_MAP[e[0]]}"/>`;
        left += e[1];
        return t;
    }).join("");
    const ratio = allCnt ? left / allCnt * 100 : 0;
    return `<svg width="${len}px" height="8px"><rect width="${len}" height="8" fill="black"/>${svgs}</svg> `
        + `${_.padLeft(ratio.toFixed(1), 4)}% ${_.padLeft((allCnt / 1000000).toFixed(1), 4)}M  `;
};

/** 资源旭日图脚本（只在控制台里手动调用时输出）。 */
const roomResEcharts = (): string => {
    return `
<script>
function gotoRoom(roomName){window.location.href = window.location.href.substring(0,window.location.href.lastIndexOf("/")+1)+roomName;}
colorMap = ${JSON.stringify(RES_COLOR_MAP)};
eval($.ajax({url:"https://fastly.jsdelivr.net/npm/echarts@5/dist/echarts.min.js",async:false}).responseText);
function showRoomResEcharts(ori,roomName ,divName){
var bgColor = '#2b2b2b';
var chartDom = document.getElementById(divName);
var myChart = echarts.init(chartDom, 'dark');
var option;

colorMap["商品资源"] = "#ccc";
colorMap["LAB资源"] = "#ccc";
colorMap["基础资源"] = "#ccc";
colorMap["压缩"] = "#ccc";
colorMap["原矿"] = "#ccc";

var tree = ${JSON.stringify(RES_TREE)};

function buildTree(node){
    let arr = [];
    if(node[0]){
        for(let resType of node){
            arr.push({
                name: resType,
                value: ori[resType],
                itemStyle: {
                    color: colorMap[resType]
                },
            })
        }
    }else{
        for(let resType in node){
            let children = buildTree(node[resType]);
            if(children.length)
                arr.push({
                    name: resType,
                    itemStyle: {
                        color: colorMap[resType]?colorMap[resType]:children[0].itemStyle.color
                    },
                    children:children
                });
        }
    }
    return arr;
}
var data =buildTree(tree);
option = {
    title: {
        text: roomName
    },
    tooltip: {
    },
    series: {
        itemStyle: {
            borderColor: "#1b1b1b",
            borderWidth: 1
        },
        type: 'sunburst',
        data: data,
        radius: [0, '95%'],
        sort: null,
        emphasis: {
            focus: 'ancestor'
        },
    }
};


option.backgroundColor= bgColor;
myChart.setOption(option);
};
</script>
`
        .replace(/[\r\n]/g, "");
};

/** 房间名标签：悬浮显示该房资源明细，点击跳转房间。 */
function roomResTips(roomName: string, data: ResourceMap): string {
    const divName = "a-" + roomName + "-6g3y-NB-" + Game.time;
    const detail = Object.entries(data).filter(entry => entry[1] > 0).sort((a, b) => b[1] - a[1]).map(entry => {
        const color = RES_COLOR_MAP[entry[0]] || "#ccc";
        return `<div style="display:flex;justify-content:space-between;gap:20px"><span style="color:${color}">${entry[0]}</span>`
            + `<span>${Math.round(entry[1]).toLocaleString()}</span></div>`;
    }).join("") || "<div>empty</div>";
    return `
<t class="${divName}" style="color:#7c97ff;position:relative;cursor:help" >[${roomName}]</t><script>
    (() => {
        const button = document.querySelector(".${divName}");
        if(!button)return;
        let tip;
        button.addEventListener("pointerenter", () => {
            if(tip)return;
            tip = document.createElement("div");
            tip.style.backgroundColor = "rgba(43,43,43,1)"; 
            tip.style.border = "1px solid";
            tip.style.borderColor = "#ccc";
            tip.style.borderRadius = "5px";
            tip.style.position = "absolute";
            tip.style.zIndex=10;
            tip.style.color = "#ccc";
            tip.style.marginLeft = "0px";
            tip.style.padding = "7px";
            tip.style.width = "300px";
            tip.style.maxHeight = "420px";
            tip.style.overflow = "auto";
            tip.innerHTML = ${JSON.stringify(detail)};
            button.append(tip);
        });
        button.addEventListener("pointerleave", () => {tip && (tip.remove(), tip = undefined);});
        button.addEventListener("click", e => {
            e.stopPropagation();
            window.location.href = window.location.href.substring(0,window.location.href.lastIndexOf("/")+1)+"${roomName}";
        });
    })();
</script>
`.replace(/[\r\n]/g, "");
}

/** 全账户总表的资源名标签：悬浮显示各房明细，点击跳转。 */
function allResTips(text: string, tipStrArray: string[], id: number, left: number): string {
    left = left - 1;
    left *= 100;
    const showCore = tipStrArray.map(e => `<t onclick="goto('${e}')"> ${e} </t>`.replace(/[\\"]/g, "%")).join("<br>");
    const time = Game.time;
    return `<t class="a${id}-a${time}">${text}</t><script>
    function goto(e){
        let roomName = e.split(":")[0].replace(/\\s+/g, "");
        window.location.href = window.location.href.substring(0,window.location.href.lastIndexOf("/")+1)+roomName;
    }(() => {
        const button = document.querySelector(".a${id}-a${time}");
        let tip;
        button.addEventListener("pointerenter", () => {
            tip = document.createElement("div");
            tip.style.backgroundColor = "rgba(43,43,43,1)"; 
            tip.style.border = "1px solid";
            tip.style.borderColor = "#ccc";
            tip.style.borderRadius = "5px";
            tip.style.position = "absolute";
            tip.style.zIndex=10;
            tip.style.color = "#ccc";
            tip.style.marginLeft = "${left}px";
            tip.width = "230px";
            tip.innerHTML = "${showCore}".replace(/[\\%]/g,'"'); button.append(tip);
        });
        button.addEventListener("pointerleave", () => {tip && (tip.remove(), tip = undefined);});
    })()
</script>
`.replace(/[\r\n]/g, "");
}

const HelperRoomResourceApi = {
    /** 房间 storage + terminal 的资源合并（不含 factory，保持旧行为）。 */
    getStorageTerminalRes(room: Room): ResourceMap {
        const store: ResourceMap = {};
        if (room.storage) HelperRoomResourceApi.addStore(store, room.storage.store);
        if (room.terminal) HelperRoomResourceApi.addStore(store, room.terminal.store);
        return store;
    },

    /** 把 store 里大于 0 的资源累加进目标 map。 */
    addStore: (store: ResourceMap, b: any): ResourceMap => {
        for (const v in b) if (b[v] > 0) store[v] = (store[v] || 0) + b[v];
        return store;
    },

    /** 全账户资源总表（按基础/压缩/POWER/商品/LAB 分组打印）。 */
    showAllRes(): string {
        const time = Game.cpu.getUsed();

        const rooms = _.values(Game.rooms).filter((e: Room) => e.controller && e.controller.my && (e.storage || e.terminal));
        const roomResAll = rooms.map((e: Room) => [e.name, HelperRoomResourceApi.getStorageTerminalRes(e)])
            .reduce((map: { [room: string]: ResourceMap }, entry: any) => {
                map[entry[0]] = entry[1];
                return map;
            }, {});

        const all = rooms.reduce((acc: ResourceMap, room: Room) => HelperRoomResourceApi.addStore(acc, roomResAll[room.name]), {});

        const base = [RESOURCE_ENERGY, "U", "L", "K", "Z", "X", "O", "H", "G"];
        const power = [RESOURCE_POWER, RESOURCE_OPS];
        // 压缩列表
        const bars = [RESOURCE_BATTERY, RESOURCE_UTRIUM_BAR, RESOURCE_LEMERGIUM_BAR, RESOURCE_KEANIUM_BAR,
            RESOURCE_ZYNTHIUM_BAR, RESOURCE_PURIFIER, RESOURCE_OXIDANT, RESOURCE_REDUCTANT, RESOURCE_GHODIUM_MELT];
        // 商品
        const cGrey = [RESOURCE_COMPOSITE, RESOURCE_CRYSTAL, RESOURCE_LIQUID];
        const cBlue = [RESOURCE_DEVICE, RESOURCE_CIRCUIT, RESOURCE_MICROCHIP, RESOURCE_TRANSISTOR, RESOURCE_SWITCH, RESOURCE_WIRE, RESOURCE_SILICON].reverse();
        const cYellow = [RESOURCE_MACHINE, RESOURCE_HYDRAULICS, RESOURCE_FRAME, RESOURCE_FIXTURES, RESOURCE_TUBE, RESOURCE_ALLOY, RESOURCE_METAL].reverse();
        const cPink = [RESOURCE_ESSENCE, RESOURCE_EMANATION, RESOURCE_SPIRIT, RESOURCE_EXTRACT, RESOURCE_CONCENTRATE, RESOURCE_CONDENSATE, RESOURCE_MIST].reverse();
        const cGreen = [RESOURCE_ORGANISM, RESOURCE_ORGANOID, RESOURCE_MUSCLE, RESOURCE_TISSUE, RESOURCE_PHLEGM, RESOURCE_CELL, RESOURCE_BIOMASS].reverse();
        // boost
        const bGrey = ["OH", "ZK", "UL", "G"];
        const gent = (r: string): string[] => [r + "H", r + "H2O", "X" + r + "H2O", r + "O", r + "HO2", "X" + r + "HO2"];
        const bBlue = gent("U");
        const bYellow = gent("Z");
        const bPink = gent("K");
        const bGreen = gent("L");
        const bWhite = gent("G");

        const formatNumber = (n: number): string => {
            const b = parseInt(String(n), 10).toString();
            const len = b.length;
            if (len <= 3) return b;
            const r = len % 3;
            return r > 0
                ? b.slice(0, r) + "," + (b.slice(r, len).match(/\d{3}/g) as RegExpMatchArray).join(",")
                : (b.slice(r, len).match(/\d{3}/g) as RegExpMatchArray).join(",");
        };

        let str = "";
        let id = 0;
        const addList = (list: string[]): void => {
            const uniqueColor = (text: string, resType: string): string => {
                if (RES_COLOR_MAP[resType]) text = "<font style='color: " + RES_COLOR_MAP[resType] + ";'>" + text + "</font>";
                return text;
            };
            let left = 0;
            const getAllRoom = (text: string, resType: string): string => {
                const arr: string[] = [];
                for (const roomName in roomResAll) {
                    arr.push(_.padLeft(roomName, 6) + ":" + _.padLeft(formatNumber(roomResAll[roomName][resType] || 0), 9));
                }
                id += 1;
                left += 1;
                return allResTips(text, arr, id, left);
            };
            list.forEach(e => str += getAllRoom(uniqueColor(_.padLeft(e, 15), e), e));
            str += "<br>";
            list.forEach(e => str += uniqueColor(_.padLeft(formatNumber(all[e] || 0), 15), e));
            str += "<br>";
        };

        str += "<br>基础资源:<br>";
        addList(base);
        str += "<br>压缩资源:<br>";
        addList(bars);
        str += "<br>POWER资源:<br>";
        addList(power);
        str += "<br>商品资源:<br>";
        addList(cGrey);
        addList(cBlue);
        addList(cYellow);
        addList(cPink);
        addList(cGreen);
        str += "<br>LAB资源:<br>";
        addList(bGrey);
        addList(bBlue);
        addList(bYellow);
        addList(bPink);
        addList(bGreen);
        addList(bWhite);
        printRichHtml(str);

        return "Game.cpu.used:" + (Game.cpu.getUsed() - time);
    },

    /** 逐房资源条（含空余容量占比），按“空余比例”升序排列。 */
    showRoomRes(): string {
        const time = Game.cpu.getUsed();
        let result = "";
        result += _.values(Game.rooms).filter((e: Room) => e.my).map((room: Room) => {
            const res = HelperRoomResourceApi.getStorageTerminalRes(room);
            let storageCap = 0;
            let terminalCap = 0;
            if (room.storage) storageCap = room.storage.store.getCapacity(RESOURCE_ENERGY) as number;
            if (room.terminal) terminalCap = room.terminal.store.getCapacity(RESOURCE_ENERGY) as number;
            let storageFreeCap = 0;
            let terminalFreeCap = 0;
            if (room.storage) storageFreeCap += room.storage.store.getFreeCapacity();
            if (room.terminal) terminalFreeCap = room.terminal.store.getFreeCapacity();
            if (storageFreeCap || terminalFreeCap) res.empty = storageFreeCap + terminalFreeCap;

            const storage = room.storage ? room.storage.store : {};
            const terminal = room.terminal ? room.terminal.store : {};
            const len = room.name.length;
            let str = "";
            for (let i = len; i < 8; i++) str += " ";
            return [roomResTips(room.name, res) + str + roomResSvg(storage as any, storageCap, 500)
                + roomResSvg(terminal as any, terminalCap, 150) + "<br>",
            (storageCap + terminalCap) ? (storageFreeCap + terminalFreeCap) / (storageCap + terminalCap) : 0] as [string, number];
        }).sort((a: [string, number], b: [string, number]) => a[1] - b[1]).map((e: [string, number]) => e[0]).join("");
        printRichHtml(result);
        return "Game.cpu.used:" + (Game.cpu.getUsed() - time);
    },
};

global.RES_COLOR_MAP = RES_COLOR_MAP;
global.RES_TREE = RES_TREE;
global.roomResSvg = roomResSvg;
global.roomResEcharts = roomResEcharts;
global.HelperRoomResource = HelperRoomResourceApi;

export { HelperRoomResourceApi, roomResSvg, roomResEcharts };
