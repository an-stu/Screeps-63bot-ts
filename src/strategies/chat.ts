/**
 * 闲聊（原 modules/闲聊 v1.0.js + modules/闲聊语料自定义.js，global.TalkAll）。
 *
 * 每只 creep 自己「唱歌」：按名字散列决定从哪一首开始，一首一首按顺序念，
 * 整首念完才换下一首；每行按 10 字分页（Screeps 的 say 上限就是 10 字符）。
 * 语料来自 `src/assets/chatCorpus.ts`（由 scripts/gen-chat-corpus.cjs 从原仓库抽取），
 * 控制台改 `global.TalkCustom` 可随时换语料，不必重编译代码。
 */
import { loadBaseChatSongs, loadDefaultChatSongs } from "../assets/chatCorpus";

/** 每页最多 10 个字符（say 的硬上限）。 */
const SAY_PAGE_SIZE = 10;
/** 清理已死 creep 的播放状态间隔（3253 是质数）。 */
const CLEAN_INTERVAL = 3253;

/** 每只 creep 的播放状态：第几首、第几行、第几页。 */
const creepMap: { [name: string]: { s: number; i: number; p: number } } = {};

/**
 * 当前可用语料：优先 `global.TalkCustom`（运行时替换立即生效），
 * 未设置时加载随包发布的自定义语料；设为空数组时回到原版内置语料。
 * 两种结构都吃：每首一个子数组，或扁平字符串数组（整体当作一首）。
 */
let baseSongs: string[][] | undefined;
function getSongs(): string[][] {
    if (global.TalkCustom === undefined) global.TalkCustom = loadDefaultChatSongs();
    const custom: unknown = global.TalkCustom;
    if (Array.isArray(custom) && custom.length) return Array.isArray(custom[0]) ? custom : [custom];
    return baseSongs ?? (baseSongs = loadBaseChatSongs());
}

/**
 * 起始曲目由**名字散列**决定：同一只 creep 每次重启都从同一首开始（可复现，不是随机），
 * 名字不同 ⇒ 自然错开，不会全场同时唱同一首歌。
 */
function startSong(name: string): number {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 100003;
    return h;
}

/**
 * 一只 creep 唱一句（按 chance 决定是否起唱；起唱后不再受概率影响）：
 * 同一首歌内按歌词顺序推进，最后一行念完才换下一首并循环。
 */
Creep.prototype.randomSay = function (this: any, chance: number): void {
    if (!(creepMap[this.name] || chance > Math.random())) return;
    const songs = getSongs();
    if (!songs.length) return;
    let st = creepMap[this.name];
    if (!st) {
        st = creepMap[this.name] = { s: startSong(this.name) % songs.length, i: 0, p: 0 };
    }
    // 推进指针，最多绕几圈防呆（空歌/空行）
    for (let guard = 0; guard < 4; guard++) {
        const song = songs[st.s % songs.length] || [];
        if (!song.length) {
            st.s = (st.s + 1) % songs.length;
            st.i = 0;
            st.p = 0;
            continue;
        }
        if (st.i >= song.length) { // 整首唱完 ⇒ 换歌
            st.s = (st.s + 1) % songs.length;
            st.i = 0;
            st.p = 0;
            continue;
        }
        const line = song[st.i] || "";
        if (st.p * SAY_PAGE_SIZE >= line.length) { // 这行念完 ⇒ 下一行
            st.i++;
            st.p = 0;
            continue;
        }
        this.say(line.substr(st.p * SAY_PAGE_SIZE, SAY_PAGE_SIZE), true);
        (global as any).__chatSays = ((global as any).__chatSays || 0) + 1; // 诊断：真正说出口的句数
        st.p++;
        return;
    }
};

/**
 * 主循环里调用一次。
 *
 * **这个导出必须存在**（原版注释记录过一次事故）：2026-10-16 重写播放逻辑时整段
 * `global.TalkAll` 被切掉，文件语法仍合法，而 main.js 里 `global.TalkAll && …` 恒为假，
 * 闲聊静默不跑且没有任何报错 —— 所以 smoke 里专门断言它有定义。
 *
 * `Memory.chatChance` 可调 0~1，含义是「哪些 creep 在唱」（1 = 全部都唱，默认）。
 */
const talkAll: any = function (): void {
    let chance = Number(Memory.chatChance);
    if (!(chance >= 0 && chance <= 1)) chance = 1;
    (global as any).__chatAll = ((global as any).__chatAll || 0) + 1; // 诊断：TalkAll 被调次数
    // chance = 0 表示「完全关闭」：**已经在唱的那只也停**。
    // randomSay 里 chance 只管「要不要起唱」，一旦开唱就会一直唱下去，
    // 所以想静音必须在入口直接返回。
    if (chance <= 0) return;
    _.values(Game.creeps).forEach((e: any) => e.randomSay(chance));
    if (Game.time % CLEAN_INTERVAL === 0) {
        _.keys(creepMap).forEach((name: string) => {
            if (!Game.creeps[name]) delete creepMap[name];
        });
    }
};

global.TalkAll = talkAll;

export { talkAll };
