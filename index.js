/**
 * dsh-bili-subagent —— host 半端
 * ============================================================================
 * 它是什么：每天替你刷一轮 B站 的插件版。
 *   1. **插件内部起那份 Python MCP**（`vendor/bilibili-mcp/mcp_server.py`），把它的能力
 *      注册成 dsh 工具（搜 / 字幕 / 评论 / 发评论 @ 人 / 登录检查）—— 用户不用再手改 profile。
 *   2. **谷时定时器**：中午 12:00–14:00、夜间 00:30–08:30（`lib/state.mjs` 里的 `WINDOWS`），
 *      开了哪个窗口才在哪个窗口自动跑；「定量刷」的数字是**每天总量上限**。
 *   3. **跑一轮** = 起一个 `dsh --profile headless <prompt>`（跟老方案同一条路，已被验证过），
 *      把 `duty.md` 交给它，报告写进 `<家>/out/<日期>.md`。
 *   4. **设置页**（`client.js`）通过 `/api/bili-duty/*` 读写配置、看状态、扫码登录。
 *
 * 家里（`$DSH_HOME/bili-duty/`）都有什么：`config.json` / `mcp_server.py`（从 vendor 铺过来，
 * 这样凭证 `bili_credential.json` 落在家里而不是插件包里）/ `duty.md` / `out/` / `duty.log`。
 * ============================================================================
 */
import { loadHostDeps } from './lib/hostdeps.mjs'

// ⭐ 这两样从**宿主那棵树**里取（拿不到就退到自己的依赖；再拿不到，defineTool 用本地等价实现）。
//    起因（2026-10-16 用户递来的完整报告 + 本机复现）：它们是 optional peer，
//    桌面版 profile 是 `autoInstallPeers: false` ⇒ 永远不装 ⇒ **裸 import 会让整条插件不激活** ✗。
const hostDeps = await loadHostDeps()
const z = hostDeps.z
const defineTool = hostDeps.defineTool
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import * as zlib from 'node:zlib'
import { McpClient } from './lib/mcp.mjs'
import { verifyRecent, appendVerifyToReport } from './lib/verify.mjs'
import { 记刷过的, 最近看过的 } from './lib/seen.mjs'
import { WINDOWS, stateDirOf, readJson, writeJson, ensureHomeFiles, inWindow, inValley, dayKey } from './lib/state.mjs'
import { loginStart, loginPoll, saveCredential, renderQrPng } from './lib/login.mjs'
import { ensureUv } from './lib/uvfetch.mjs'
import { restorePythonPath, venvPythonPath } from './lib/platform-runtime.mjs'
import { createSelfUpdate } from './lib/selfupdate.mjs'
import { readWatchUnread, readAtReplies, deliverWatchBatch, createWatchTick, 私信有新, 要不要看提醒 } from './lib/watch.mjs'

export const name = 'bili-scroll'
export const inject = ['webServer', 'tools', 'settings', 'subagents', 'agents', 'llm']

/**
 * 🔴 每个字段都要 `.extra('volatile', true)`：DSH 的 settings.update() 只认 volatile 字段
 *    （`volatileForm(schema)`，见 dsh-settings），没有这个标记写设置时会抛
 *    "Plugin entry … has no volatile fields"。另外两个条件是：
 *    **loader entry 的 id 必须等于命名空间名**（我们 patch 里就是 `bili-scroll`）+ **本模块导出 Config**。
 */
// ⚠️ schemastery 彻底拿不到时，这里会是 undefined —— **插件照常加载**，只是设置页降级
//    （宁可少一个设置页，也不能因为一个 import 让整条插件不激活 ✗）

// ⭐ 可配置的提示词模板（设置页能改；占位符：{owner}=主人称呼、{direction}=方向、{n}=条数）
const SCAN_PROMPT_TMPL = '你去 B 站帮我转一圈，看看有什么值得看的。\n\n这次想看的：{direction}\n\n别急着下结论，按这个来：\n先搜一搜（**默认优先看近 7 天的**，按播放或最新都行），标题看着没意思的就跳过；\n⚠️ 「近 7 天」只是默认偏好，**不是硬门槛**：方向里点名了某条/某个时间的视频，就按点名的来，别拿「不在 7 天窗口内」当理由拒绝；确实要放宽，就先按点名的去找。\n有点意思的，再看看简介，判断值不值得点进去；\n觉得值得，就把它的字幕读一遍，弄清楚到底讲了什么——没字幕的就跳过；\n顺手翻翻评论区，看看大家真实怎么说。\n\n最后挑出最值得的，最多 {n} 条。每条都跟我说清楚：标题、BV号、讲了什么、为什么值得、评论区反响怎么样。\n每条再单独标一行「**档位：值得看 / 可以看 / 不值当**」（三选一，别写别的词），方便以后按档翻。\n\n⚠️ 每条第一行单独写「### BV号」，方便我统计。\n写完把报告交给我就行，不用替我发评论、也不用发私信——那些我自己来。'

// ⭐ 自动刷触发语：到点时往「目标会话」里塞给伙伴的那一句（设置页可改）
// ⭐ 定点看一条（2026-10-22）：@ 她的、或她私信转发给她的那条视频，**不是**"帮我刷/帮我挑"，
//    而是"就这一条，你去看完回来告诉我"。跟 scanPrompt 是两套，别混。
const WATCH_TMPL = '去看这一条视频：{bvid}\n\n'
  + '这是{owner}专门给我的（@ 了我、或者私信转给我），**只看这一条**，不用搜别的、也不用挑。\n'
  + '按这个来：先把它的字幕读一遍（没字幕就翻评论区、看简介），弄清楚它到底讲了什么；\n'
  + '再翻翻评论区，看大家真实在说什么。\n\n'
  + '回来就跟我说这几件：① 它讲了什么（两三句，别复述全文）② 值不值得看、为什么 ③ 评论区什么反应。\n'
  + '⚠️ 第一行写「### {bvid}」，第二行单独写「**标题**：<这条视频的标题>」，方便我统计。\n'
  + '看完把报告交给我就行 —— 发不发评论、发不发私信，我自己来。'

const TRIGGER_TMPL = '（到谷时啦，去 B 站刷一轮吧～想看什么方向你自己定，用 bili_scan 就行；刷完按设置，该发评论发评论、该发私信发私信。）'

/**
 * ⭐ 2026-10-26（主人要的）：**到点发动态派给谁、说什么**。
 * 不绑当前对话 —— 插件到点把这段派给设置里选的那个会话，那边的伙伴自己读报告、写动态、回评论。
 * 占位符：{owner}=称呼、{home}=插件家目录（报告就在 <home>/out/<日期>.md）。
 */
const DYNAMIC_TMPL = [
  '到点了，把今天刷 B站 的东西写成一条公开动态发出去。',
  '',
  '1）先看今天刷到了什么：读 `{home}/out/<今天的日期>.md`，再加上这个会话里这一轮的内容，挑出 1–3 件真值得说的。',
  '2）用 `bili_send_dynamic` 发出去：人话、具体、带 BV 号，300 字以内。别写成通稿、别排比、别用「干货满满」这类词；今天确实没有值得写的，就不发。',
  '3）顺手去今天看过的视频评论区挑 1–2 条能接上话的评论，用 `bili_reply` 带 rpid 回一句：短、像随手接话，同一个人别连着回。B站 会自己加「回复 @某某」，正文里不要手打 @。',
  '4）发完跟{owner}说一句：动态发了没、发了什么、回了谁的哪条评论。',
].join(String.fromCharCode(10))

/**
 * ⭐ 2026-10-24（主人提的）：**评论区提示也单独抽出来、可以自己改规则**。
 *
 * 起因：她连着几条公开评论全是同一个模子 ——
 *   「"抄一句原话"，这条我/这三步，比我看的任何…都…@某某」
 * 查下来不是模型笨，是原来的指令只写了「极短：只点一个最有意思的点/梗」——
 *   要"点一个点"就得先引用，要"极短"最省字的就是比较级 ⇒ 每次都走同一条路。
 *
 * 这段就是「评论内容怎么写」的规则，**设置页能改**。
 * 占位符：{owner}=主人称呼、{mention}=要 @ 的人、{quota}=这一轮最多几条、{style}=这一轮的口吻
 * 下面这些「机制性」的话不进模板（工具名、楼中楼别手打 @）——
 * 那些是必须照做的，写死了更省心。
 */
const COMMENT_TMPL = [
  '评论一句话到两句，别排比、别列点。',
  '',
  '挑一个具体的点说就行，不用总结全文，也不用面面俱到。',
  '不用非夸它，也别写成读后感 —— 像平时刷到视频随手留一句那种就对了。',
  '',
  '「比…更…」「值得记住」「干货满满」这类词太满了，一出现就像模板；上来先抄一句原话加引号也一样。',
  '这一轮可以这么起头：{style}',
  '最多 {quota} 条；末尾记得带「@{mention}」（新评论 B站 不会自己加）。',
].join('\n')

// 口吻轮盘：每次刷随机抽一种，避免每条都一个调门
const COMMENT_STYLES = [
  '像刚想到一件事，先说结论再补为啥',
  '带点自嘲，顺手提个自己的糗事',
  '只夸一处具体的，不多解释',
  '反问一句，把话头留给别人',
  '补个自己的例子（真事或假设都行）',
  '只说半句，留个钩子',
  '像跟熟人随口一提，不用力',
]

// ⭐ 投递提示的**默认模板**：设置页直接把这个当默认值填在框里（不是留空！）
//    占位符：{owner} {mention} {commentQuota} {uid}
//            {commentBlock} / {dmBlock} / {bothBlock}（这三段按设置自动填或留空）
const HINT_TMPL = [
  '这份报告是给你的内部情报。接下来**你来**决定怎么递给{owner}（用你的口吻、别把内部术语写进去）',
  '{commentBlock}',
  '{dmBlock}',
  '{bothBlock}',
  '{noneBlock}',
  '⚠️ 无论会话里讲、评论、还是私信，**都必须带 BV 号**（标题后紧跟 BV1xxxxxxx），{owner} 要靠它找原视频。',
].join('\n')

export const Config = !z ? undefined : z.object({
  /** 定量刷：每天最多挑几条 */
  perDay: z.natural().default(5).extra('volatile', true),
  /** ⭐ 两轮自动刷之间至少隔几小时（**老字段，0.7.1 起由 gapMin 取代**，读到会换算成分钟） */
  gapHours: z.natural().default(3).extra('volatile', true),
  /** ⭐ 两轮自动刷之间至少隔几分钟（5–720）。想跑得密就调小（周末狂刷） */
  gapMin: z.natural().default(180).extra('volatile', true),
  /** 自动刷时段：manual = 只手动 / valley = 只在谷时 / always = 全天都跑 */
  autoMode: z.string().default('manual').extra('volatile', true),
  /** 峰谷自动刷（**老开关，还认**：开着 = valley，关着 = manual；新的看 autoMode） */
  peakValley: z.boolean().default(false).extra('volatile', true),
  /** 峰谷子开关：中午 / 晚上 */
  noon: z.boolean().default(true).extra('volatile', true),
  night: z.boolean().default(true).extra('volatile', true),
  /** 自动评论 @ 使用者（默认关 —— 会拿用户的号说话，必须他自己开） */
  autoComment: z.boolean().default(false).extra('volatile', true),
  /** ⭐ 私信投递：off=只发评论（现状）· only=只私信（完全不公开评论）· both=评论 + 私信 */
  dmMode: z.string().default('off').extra('volatile', true),
  /** ⭐ 私信发给谁的 UID（数字）。要在 dmMode 不是 off 时填 */
  dmUid: z.natural().default(0).extra('volatile', true),
  /** ⭐ 每轮最多发几条评论（每条里 @ 一次下面那个人）；**有效范围 0–20，口径见 clampPatch**（0 = 不发评论）
   *  ⚠️ 这里故意**不加 `.max(20)`**：schema 校验不过 ⇒ cordis 拒收这条 entry ⇒ **整条插件不激活** ✗
   *     （跟 schemastery 拿不到时的降级同一个道理）—— 范围一律由 clampPatch 在**写**和**读**两头钳。 */
  commentPerRound: z.natural().default(1).extra('volatile', true),
  /** ⭐ 要 @ 谁（B站 昵称）；**留空 = 不发评论** —— 评论存在的意义就是 @ 那一下 */
  mentionName: z.string().default('').extra('volatile', true),
  /** 关注关键词（空了用章程里默认那几组） */
  keywords: z.array(z.string()).default([]).extra('volatile', true),
  /** Python：指向 venv 里的那个最好 */
  pythonPath: z.string().default('python').extra('volatile', true),
  /** 日报形态：full=完整（现状）· brief=每条一两行 · off=不写报告（只发评论） */
  reportLevel: z.string().default('full').extra('volatile', true),
  /** ⭐ 派子代理刷 B 站用的 provider（默认用主人自己 API 里的，避用官方 key） */
  subProvider: z.string().default('').extra('volatile', true),
  /** ⭐ 派子代理刷 B 站用的模型 */
  subModel: z.string().default('').extra('volatile', true),
  /** 每次（每轮）最多挑几条（一次挑一条更清爽，默认 1） */
  perScan: z.natural().default(1).extra('volatile', true),
  /** ⭐ 自动刷在哪个会话触发（留空 = 自动挑最近聊过的那个会话） */
  targetSession: z.string().default('').extra('volatile', true),
  /** ⭐ 主人的称呼（提示词里所有称呼都跟这个走） */
  ownerName: z.string().default('你').extra('volatile', true),
  /** ⭐ 子代理的人设+流程提示词（占位符 {owner}/{direction}/{n}） */
  scanPrompt: z.string().default(SCAN_PROMPT_TMPL).extra('volatile', true),
  /** ⭐ 投递提示（发给伙伴看的那段）——空 = 用内置那套默认；可整段改，占位符见 HINT_PLACEHOLDERS */
  hintPrompt: z.string().default(HINT_TMPL).extra('volatile', true),
  /** ⭐ 自动刷触发语（到点塞进目标会话的那句）——可改，{owner}=称呼 */
  triggerPrompt: z.string().default(TRIGGER_TMPL).extra('volatile', true),
  /** ⭐ 定点看一条（@ 她 / 私信转发的）用的提示词，占位符 {bvid} {owner} */
  watchPrompt: z.string().default(WATCH_TMPL).extra('volatile', true),
  /** ⭐ 评论怎么写（规则可自己改）——占位符 {owner} {mention} {quota} {style} */
  commentPrompt: z.string().default(COMMENT_TMPL).extra('volatile', true),
  /** ⭐ 门槛：播放量低于这个数的直接不返回给子代理（0 = 不过滤） */
  minViews: z.natural().default(0).extra('volatile', true),
  /** ⭐ 门槛：发布不足这么多天的直接不返回给子代理（0 = 不过滤） */
  minAgeDays: z.natural().default(0).extra('volatile', true),
  // ⚠️ 2026-10-22 补：下面这几个字段之前**漏在 schema 外**了（inbox 那批 + 三连那批）。
  //    后果：设置页保存它们时，写 DSH 设置层会被拒（config.json 能存，但会报「写 DSH 设置失败」）。
  //    以后再加配置字段，**记得同步这里**。
  /** 收到的 @ 和回复：每轮顺手看一眼 */
  inboxOn: z.boolean().default(true).extra('volatile', true),
  /** 额外要理的人（逗号分隔 uid）；留空 = 谁都理 */
  inboxUids: z.string().default('').extra('volatile', true),
  /** 同一条只提醒一次 */
  inboxOnceOnly: z.boolean().default(true).extra('volatile', true),
  /** 没回的话最多提醒几次 */
  inboxMaxRemind: z.natural().default(2).extra('volatile', true),
  /** 一天最多回「别人」几条 */
  inboxPerDay: z.natural().default(5).extra('volatile', true),
  /** ⭐ 随叫随到：有人找我就马上告诉你（**总开关，默认关**） */
  watchOn: z.boolean().default(false).extra('volatile', true),
  /** 随叫随到 —— 私信这一路 */
  watchDm: z.boolean().default(true).extra('volatile', true),
  /** 随叫随到 —— @ 和回复这一路 */
  watchAt: z.boolean().default(true).extra('volatile', true),
  /** 随叫随到：每隔几秒问一次（有效 60–1800，读时钳） */
  watchInterval: z.natural().default(120).extra('volatile', true),
  /** 随叫随到时段：valley = 只在谷时 / always = 全天 */
  watchScope: z.string().default('valley').extra('volatile', true),
  /** 三连模式：off / like / coin / fav / like_fav / triple */
  tripleMode: z.string().default('off').extra('volatile', true),
  /** 投币枚数 1~2 */
  tripleCoin: z.natural().default(1).extra('volatile', true),
  /** 每条视频写一份笔记 */
  notesOn: z.boolean().default(true).extra('volatile', true),
  /** ⭐ 允许发公开动态（拿自己号对外发言，**默认关**） */
  dynamicOn: z.boolean().default(false).extra('volatile', true),
  /** ⭐ 每天最多发几条公开动态（1–10；范围由 clampPatch 钳） */
  dynamicPerDay: z.natural().default(3).extra('volatile', true),
  /** ⭐ 两条动态之间至少隔几分钟（1–720；范围由 clampPatch 钳） */
  dynamicGapMin: z.natural().default(10).extra('volatile', true),
  /** ⭐ 到点自动发动态（默认关）：到点由插件把一句话派给指定会话，**不绑当前对话** */
  dynamicAutoOn: z.boolean().default(false).extra('volatile', true),
  /** ⭐ 到点时间 HH:mm（北京时间） */
  dynamicTime: z.string().default('22:00').extra('volatile', true),
  /** ⭐ 派给哪个会话；留空 = 跟「自动刷在哪个会话」同一个 */
  dynamicSession: z.string().default('').extra('volatile', true),
  /** ⭐ 派过去的那句话（占位符 {owner} {home}） */
  dynamicPrompt: z.string().default(DYNAMIC_TMPL).extra('volatile', true),
  /** ⭐ 静默时段（默认关）：谷时里也不想让它跑的那一段，可以跨零点 */
  quietOn: z.boolean().default(false).extra('volatile', true),
  /** 静默从几点开始 HH:mm */
  quietFrom: z.string().default('23:00').extra('volatile', true),
  /** 静默到几点结束 HH:mm */
  quietTo: z.string().default('12:00').extra('volatile', true),
  /** 静默时段里「随叫随到」也一起停（默认开） */
  quietMuteWatch: z.boolean().default(true).extra('volatile', true),
})

/**
 * ⭐ 0.10.0：静默时段判定（纯函数，单测直接打它）。
 *   设 = { on, from: 'HH:MM', to: 'HH:MM' }；起 > 止 表示跨零点。
 *   ⚠ 起止写一样、格式不对、或者没开，都当「不静默」—— 不要因为一个人填错，
 *     就把一整天都变成静默（那是比不静默更糟的故障）。
 */
export function 在静默时段(now, 设 = {}) {
  if (!设 || !设.on) return false
  const 到分 = (t) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(t || '').trim())
    return m ? Number(m[1]) * 60 + Number(m[2]) : null
  }
  const 起 = 到分(设.from)
  const 止 = 到分(设.to)
  if (起 === null || 止 === null || 起 === 止) return false
  const 现在 = now.getHours() * 60 + now.getMinutes()
  return 起 < 止 ? (现在 >= 起 && 现在 < 止) : (现在 >= 起 || 现在 < 止)
}


/**
 * ⭐ 给所有 Python 子进程统一 UTF-8。
 * 起因（2026-10-16，用户在评论区反馈）：Windows 上 Python 默认按 GBK 编解码，
 * 我们的脚本 / 内置 MCP 都会往管道里打中文与 emoji（`✅`、`—` 之类），一进管道就可能
 * 报 UnicodeDecodeError / 乱码或直接中断。**编码这种环境差异，插件该自己钉死，不该让用户碰。**
 */
const pyEnv = (extra = {}) => ({
  ...process.env,
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
  ...extra,
})

/* ⭐ 随叫随到的几个纯函数（不碰 ctx / config，单独提出来是为了能自测） */
/** 问一次的间隔：钳在 60–1800 秒，非法值回默认 120 */
export function 钳提醒间隔(v) {
  return Math.max(60, Math.min(1800, Number(v) || 120))
}
const 时刻 = (ts) => {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return p(d.getHours()) + ':' + p(d.getMinutes())
}
const 剪短发 = (s, n = 200) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}
/** 把「有人找你」的几条拼成一句话递给伙伴（她在会话里看到的就是这段） */
export function 拼提醒文案(items) {
  const 行 = (items || []).map((x) => {
    if (x.种类) {
      const 啥 = x.种类 === 'at' ? '有人 @ 你' : (x.种类 === 'reply' ? '有人回了你的评论' : '有人找你')
      // ⭐ 0.9.5：把 rpid / root 一并写出来 —— 这是**能回楼中楼唯一的钥匙**。
      //   递到会话里的只有这段文本，结构化字段带不过去，所以 id 得落在字面上。
      const 号 = x.楼
        ? '［rpid ' + x.楼 + (x.层 && Number(x.层) !== Number(x.楼) ? '　root ' + x.层 : '') + '］'
        : ''
      // ⭐ 1.0.5：动态 / 专栏 / 音频 里来的 @ 和回复**没有 BV 号**（上游本来就不给），
      //   得把「在哪一条上」写出来，不然 agent 拿着这条也找不到地方。
      const 在哪 = x.bv
        ? '（' + x.bv + '）'
        : (!x.标的 ? ''
          : (Number(x.业务) === 17 ? '（动态 ' + x.标的 + '：https://t.bilibili.com/' + x.标的 + '）'
            : (Number(x.业务) === 11 ? '（专栏 cv' + x.标的 + '）'
              : (Number(x.业务) === 12 ? '（音频 au' + x.标的 + '）' : ''))))
      return '· ' + 啥 + '｜' + (x.谁 || '有人') + 在哪 + '：'
        + (x.内容 || '（没文字）') + (x.ts ? '　' + 时刻(x.ts) : '') + 号
    }
    return '· 私信｜' + (x.谁 || '有人') + '：' + (x.内容 || '（没文字）')
      + (x.bv ? '　视频 ' + x.bv : '') + (x.ts ? '　' + 时刻(x.ts) : '')
  })
  // ⭐ 0.9.5：真有 rpid 时，末尾补一句「怎么回楼中楼」。
  //   递到会话里的只有这段文本，结构化字段带不过去，所以得让 agent 看见用法。
  const 有号 = (items || []).some((x) => Number(x.楼) > 0)
  const 有非视频 = (items || []).some((x) => !x.bv && Number(x.业务) > 0)
  const 行们 = [
    '（B站 有人找你 —— 我刚看到的）',
    '',
    ...行,
    '',
  ]
  if (有号) {
    行们.push('（想回在对方那条下面：用 `bili_reply`，bvid 用上面那个，rpid 用［］里的号；有 root 就一并带上。'
      + '不带 rpid 就变成在视频下发新评论 + 手动 @ 了。）')
  }
  if (有非视频) {
    // ⭐ 1.0.5：动态 / 专栏 里的 @ 回不了 —— `bili_reply` 只认视频（bvid）。先说清楚，
    //   免得 agent 拿着一个动态号去调 bili_reply，然后一直报参数错。
    行们.push('（标着「动态 / 专栏 / 音频」的那几条，`bili_reply` 回不了 —— 它只认视频 BV 号。'
      + '要回就打开上面那个链接回，或者先跟本人说一声再定。）')
  }
  行们.push('要不要回、要不要看，你定；我只是先把话带到。')
  // 一条都没有时别留一串空行（以前 [] 会拼出三个连续换行）
  return 行们.filter((x, i, a) => !(x === '' && a[i - 1] === '')).join('\n')
}

/**
 * ⭐ 0.9.10：这台 DSH 该用哪种子代理接口。
 *   rc.1 / rc.2：`startActivation(spec)`
 *   rc.3      ：`startContinuable(spec)`（可续，形状一样）和 `start(provider, request)`（一次性）
 * 按「有哪个用哪个」的顺序认，都没有就返回 'none'（调用方走兜底新建会话）。
 */
export function 选子代理接口(服务) {
  const 有 = (名) => Boolean(服务) && typeof 服务[名] === 'function'
  if (有('startContinuable')) return 'continuable'
  if (有('startActivation')) return 'activation'
  if (有('start')) return 'start'
  return 'none'
}

/**
 * ⭐ 1.0.1：造子代理的调用参数。
 *
 * 这里踩过两次坑，形状**每个版本都不一样**：
 *   · rc.1 / rc.2：`startActivation({ provider, label, request: { prompt, parent }, signal, delivery })`
 *   · rc.3      ：`startActivation` 还在，但要的是**扁平 spec** —— 它内部读的是 `spec.parent.id`，
 *                  `parent` 和 `prompt` 都在顶层，不包 `request`
 *   · 另外还有 `startContinuable(spec)`（request 包一层）和 `start(name, request)`（一次性）
 *
 * 所以这里不猜：把几种形状都造出来，调用方挨个试，哪个不抛用哪个。
 */
export function 造子代理参数(模式, 基 = {}) {
  const provider = String(基.provider || 'spawn')
  const label = String(基.label || '')
  const parent = 基.parent
  const prompt = 基.prompt
  const signal = 基.signal
  const 额外 = 基.agentOptions ? { agentOptions: 基.agentOptions } : {}
  const 请求 = { prompt, parent, signal, ...额外 }
  if (模式 === 'continuable') {
    return { provider, label, request: 请求, signal }
  }
  if (模式 === 'activation-flat') {
    // rc.3：parent / prompt 都在顶层
    return { provider, label, parent, prompt, signal, delivery: 'caller', ...额外 }
  }
  if (模式 === 'activation-nested') {
    // rc.1 / rc.2：包一层 request
    return { provider, label, request: 请求, signal, delivery: 'caller' }
  }
  if (模式 === 'start') {
    // rc.3 的一次性派活：start(name, request)
    return { 名: provider, 请求: { label, prompt, parent, signal, ...额外 } }
  }
  return null
}

/**
 * ⭐ 2026-12-01：会话 / agent 的身份，**每一项读取都 try**。
 *
 * 这台 DSH 上 `agent.id` 是 getter，内部读 `session.id`；会话没就绪时这一读就抛
 * `Cannot read properties of undefined (reading 'id')`。scanWith 里原来那两句
 * `if (!父 || !父.id)` 正好裸读它，于是整条 bili_scan 在打出任何一条日志之前就死掉
 * （只在调用方留一句「派子代理失败：Cannot read properties of undefined (reading 'id')」）。
 */
export function sessionIdOf(session) {
  if (!session) return ''
  for (const k of ['id', 'sessionId', 'key', 'sessionKey', 'sid']) {
    try { const v = session[k]; if (typeof v === 'string' && v) return v } catch {}
  }
  return ''
}

/**
 * 会话 id 有两种写法（`xxx` / `session-xxx`），字面比较会出「明明选的是这间，却说它没醒着」。
 * 比较一律先去掉前缀。
 */
export function 会话键(v) {
  const s = String(v == null ? '' : v).trim()
  return s.startsWith('session-') ? s.slice('session-'.length) : s
}

/**
 * 这个 agent / session 能不能拿到身份。
 * 读身份永远走 {@link sessionIdOf}（里面每项 try），**不要直接读 `x.id`**。
 */
export function 会话有身份(x) {
  if (!x) return false
  return Boolean(sessionIdOf(x.session) || sessionIdOf(x))
}

/**
 * 自动刷「这一轮没投出去」时，把刚记上的额度退回 —— **只退今天的**。
 *
 * ⚠ 2026-12-08（用户报的「今天只跑了 1 轮，界面却显示跑了 5 轮」）：
 *   跨天第一轮失败时，退回用的是 `bumpState` 之前读到的 `st.count / st.picked`，
 *   那时 `st.day` 还是**昨天**，count 是昨天的数（比如 4）。`bumpState` 已经把 day 换成今天、
 *   把计数清零过，于是这 4 就被当成「今天的账」写回去；凌晨真跑成的那一轮再 +1 ⇒ 显示 5 轮，
 *   剩下几轮额度全被吃掉 —— 中午、晚上都不会再自动跑了。
 *
 * 所以退回时一律换算成「今天开始的数」：
 *   · count / picked 用 `used`（本轮开始前今天已用几轮，跨天时就是 0）；
 *   · windows / lastRunAt / lastWhy 只在它们属于今天时才退回（否则用今天的空白值）。
 */
export function 退额补丁(st, { today = '', used = 0 } = {}) {
  const 同一天 = String((st && st.day) || '') === String(today || '')
  const 前 = Math.max(0, Number(used) || 0)
  return {
    count: 前,
    picked: 前,
    windows: 同一天 ? { ...((st && st.windows) || {}) } : {},
    lastRunAt: 同一天 ? ((st && st.lastRunAt) || null) : null,
    lastWhy: 同一天 ? ((st && st.lastWhy) || null) : null,
  }
}

export function apply(ctx, config) {
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  // ⭐ 自己的版本号（从 package.json 读，设置页要显示它）
  let myVer = ''
  const myVersion = () => {
    if (myVer) return myVer
    try { myVer = String(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version || '') } catch { myVer = '' }
    return myVer
  }
  const stateDir = stateDirOf(ctx)

  // ⭐ "就绪"必须检查依赖真的装上了，不能只看目录存不存在
  //    （2026-10-15：只看目录，害一位真实用户"显示就绪但其实装失败"白折腾 ✗）
  const sitePkgs = (venvRoot) => {
    const win = join(venvRoot, 'Lib', 'site-packages')
    if (existsSync(win)) return win
    try {
      const lib = join(venvRoot, 'lib')
      for (const d of readdirSync(lib)) {
        if (!d.startsWith('python')) continue
        const p = join(lib, d, 'site-packages')
        if (existsSync(p)) return p
      }
    } catch { /* 没有就算了 */ }
    return win
  }
  const hasPkg = (venvRoot, prefix) => {
    try { return readdirSync(sitePkgs(venvRoot)).some((n) => n.startsWith(prefix)) } catch { return false }
  }
  const venvReadyNow = () => existsSync(venvPython()) && hasPkg(join(stateDir, '.venv'), 'bilibili_api')
  const cfgFile = join(stateDir, 'config.json')
  const logFile = join(stateDir, 'duty.log')
  const outDir = join(stateDir, 'out')
  mkdirSync(outDir, { recursive: true })

  const log = (msg) => {
    const line = `${new Date().toISOString()}  ${msg}`
    try { appendFileSync(logFile, line + '\n', 'utf8') } catch { /* 日志写不进去也不致命 */ }
    try { ctx.logger?.info?.(`[bili-duty] ${msg}`) } catch { /* 没有 logger 就算了 */ }
  }

  // 宿主依赖是从哪儿取的（桌面版那次事故的排查看这里：duty.log 里会写明白）
  for (const n of hostDeps.notes) log(n)

  /**
   * ⚠️ 2026-10-14 事故（第一次挂上就炸了整个 DSH，见当天的 lesson）：
   *   `apply(ctx, config)` 传进来的那个 `config`，字段值**不保证是标量** —— 我们的 `config.pythonPath`
   *   是个**对象**、`config.keywords` 也不是数组（日志里打成 `[object Object]`）。对象是"真值"，
   *   于是 `if (!cfg.peakValley) return` 这类守卫全部失效，一路走到 `cfg.keywords.filter(...)`
   *   抛 TypeError —— 而那是在**定时器回调**里，没人接 ⇒ **整个 dsh 进程被带走** ✗✗。
   *   ⇒ 两条规矩：
   *     ① 逐字段按默认值的类型挑一遍（拿不准就用默认值），再叠自己的 `config.json`；
   *     ② **定时器回调里绝不让异常外冒**（见 tick）—— 未捕获异常会杀掉整个宿主进程。
   */
  const DEFAULTS = {
    perDay: 5, gapHours: 3, gapMin: 180, autoMode: 'manual', peakValley: false, noon: true, night: true, autoComment: false,
    dmMode: 'off', dmUid: 0,
    keywords: [], commentPerRound: 1, mentionName: '', pythonPath: 'python', reportLevel: 'full',
    subProvider: '', subModel: '',
    perScan: 1,
    targetSession: '',
    ownerName: '你',
    scanPrompt: SCAN_PROMPT_TMPL,
    hintPrompt: HINT_TMPL,
    triggerPrompt: TRIGGER_TMPL,
    watchPrompt: WATCH_TMPL,   // ⭐ 定点看一条（@ 她 / 私信转发的）用的提示词
    commentPrompt: COMMENT_TMPL, // ⭐ 评论怎么写（可改；{owner} {mention} {quota} {style}）
    minViews: 0,      // 播放量低于这个数的不给子代理看（0 = 不过滤）
    minAgeDays: 0,    // 发布不足这么多天的不给子代理看（0 = 不过滤）
    // ⭐ 收到的 @ 和回复：每轮顺手看一眼，把内容**递给伙伴本人**，回不回她自己定
    inboxOn: true,
    inboxUids: '',        // 额外要理的人（逗号分隔 uid）。留空 = 只理「私信 UID」那个号
    inboxOnceOnly: true,  // 同一条只提醒一次（= 别人最多回 1 条）
    inboxMaxRemind: 2,    // 没回的话最多提醒几次，之后不再提
    inboxPerDay: 5,       // ⭐ 一天最多回「别人」几条 —— 防刷，也防她一天耗太多
    // ⭐ 随叫随到（2026-10-24）：有人 @ 你 / 私信你，不用等下一轮刷，隔一会儿就问一次
    //    ⚠️ B站 没有推送接口，只能"定时去问一句"；默认关，谁要谁自己开
    watchOn: false,
    watchDm: true,        // 私信这一路
    watchAt: true,        // @ 和回复这一路
    watchInterval: 120,   // 每隔几秒问一次（有效 60–1800）
    watchScope: 'valley', // valley = 只在谷时问 / always = 全天
    // ⭐ 三连（2026-10-22 她要的）：给「这一轮最值得的那条」做点动作
    //    off=不动 / like=只点赞 / coin=只投币 / fav=只收藏 / like_fav=点赞+收藏 / triple=一键三连
    //    ⚠ 默认 off：别人装了不该莫名给视频点赞、更不该花人家的硬币
    tripleMode: 'off',
    tripleCoin: 1,        // 投币枚数（1 或 2）
    notesOn: true,        // 每条视频写一份笔记（reports/<BV>-<日期>.md）
    // ⭐ 发公开动态（2026-10-25 主人要的）：拿自己号在主页对外说话，**默认关** ——
    //    跟 autoComment 同一个道理，谁要谁自己开；没开时只能靠 force 单次放行
    dynamicOn: false,
    dynamicPerDay: 3,     // 每天最多几条动态（1–10）
    dynamicGapMin: 10,    // 两条之间至少隔几分钟（1–720）
    // ⭐ 到点自动发（2026-10-26）：插件到点派一件事给指定会话，不绑当前对话
    dynamicAutoOn: false,
    dynamicTime: '22:00',
    dynamicSession: '',   // 留空 = 跟 targetSession 同一个
    dynamicPrompt: DYNAMIC_TMPL,
    // ⭐ 0.10.0：**静默时段** —— 谷时里也不想让它跑的那一段（可以跨零点，23:00 → 12:00）。
    //    跟谷时窗口是两回事：那是官方定价区间，不能改；这个只会把能跑的时段再缩小。
    quietOn: false,
    quietFrom: '23:00',
    quietTo: '12:00',
    quietMuteWatch: true,   // 「随叫随到」在静默时段里也一起停（有人 @ 你，等醒了再说）
  }
  const normalize = (src, base) => {
    const out = { ...base }
    for (const k of Object.keys(base)) {
      const v = src?.[k]
      if (v === undefined || v === null) continue
      if (Array.isArray(base[k])) { if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string') }
      else if (typeof base[k] === 'number') { const n = Number(v); if (Number.isFinite(n)) out[k] = n }
      else if (typeof base[k] === 'boolean') { if (typeof v === 'boolean') out[k] = v }
      else if (typeof base[k] === 'string') { if (typeof v === 'string') out[k] = v }
    }
    return out
  }
  /* ── 配置从哪来：DSH 自带的「插件设置」页 > 插件自己的 config.json > 默认值 ──
   * 老代码是 `normalize(readJson(cfgFile, {}), normalize(config, DEFAULTS))` —— config.json 一刀切盖住宿主，
   * 后果：用户在 DSH 自带的插件设置页里改了值，插件照旧读 config.json 的旧值 ⇒ **静默不生效** ✗。
   * 判据用 describe() 给的 `user` 层（= 用户在原生设置页**显式设过**的键）：
   *   设过的键 ⇒ 听宿主的；没设过 ⇒ 还是 config.json 说了算（老用户零回归 ✓）。
   * 拿不到设置服务就完全退回老行为。
   */
  /* ⭐ 「设置里能写什么范围」收在一处 —— HTTP 接口、bili_config 工具、**读配置**三处都走它，
   *    所以 perDay 0–50 / commentPerRound 0–20 这些数字**只有这一份**（schema 里不再写一遍）。
   *    （2026-10-16 审查修：原来只有 HTTP 路径钳制，工具路径连 perDay 都能写任意值；
   *      commentPerRound 两条路径都没钳，直接 POST 能写 9999）
   *    （2026-10-17 复查补：DSH 原生设置页那条路我们钳不到**写** —— 用户能在那儿直接填 9999 ⇒
   *      loadCfg 读回来也过一遍，写进去和读出来一个口径） */
  const clampPatch = (patch) => {
    const p = { ...patch }
    if ('perDay' in p) p.perDay = Math.max(0, Math.min(Number(p.perDay) || 0, 50))
    if ('gapHours' in p) p.gapHours = Math.max(1, Math.min(Number(p.gapHours) || 3, 12))
    if ('gapMin' in p) p.gapMin = Math.max(5, Math.min(Number(p.gapMin) || 180, 720))
    if ('autoMode' in p) p.autoMode = ['manual', 'valley', 'always'].includes(String(p.autoMode)) ? String(p.autoMode) : 'manual'
    if ('reportLevel' in p) p.reportLevel = ['full', 'brief', 'off'].includes(String(p.reportLevel)) ? String(p.reportLevel) : 'full'
    if ('commentPerRound' in p) p.commentPerRound = Math.max(0, Math.min(Number(p.commentPerRound) || 0, 20))
    if ('minViews' in p) p.minViews = Math.max(0, Math.min(Number(p.minViews) || 0, 100000000))
    if ('minAgeDays' in p) p.minAgeDays = Math.max(0, Math.min(Number(p.minAgeDays) || 0, 365))
    if ('tripleMode' in p) p.tripleMode = ['off','like','coin','fav','like_fav','triple'].includes(String(p.tripleMode)) ? String(p.tripleMode) : 'off'
    if ('tripleCoin' in p) p.tripleCoin = Math.max(1, Math.min(Number(p.tripleCoin) || 1, 2))
    if ('notesOn' in p) p.notesOn = Boolean(p.notesOn)
    if ('dynamicOn' in p) p.dynamicOn = Boolean(p.dynamicOn)
    if ('dynamicPerDay' in p) {
      const n = Number(p.dynamicPerDay)
      p.dynamicPerDay = Number.isFinite(n) ? Math.max(1, Math.min(n, 10)) : 3
    }
    if ('dynamicGapMin' in p) {
      const n = Number(p.dynamicGapMin)
      p.dynamicGapMin = Number.isFinite(n) ? Math.max(1, Math.min(n, 720)) : 10
    }
    if ('dynamicAutoOn' in p) p.dynamicAutoOn = Boolean(p.dynamicAutoOn)
    if ('dynamicTime' in p) {
      const t = String(p.dynamicTime || '').trim()
      p.dynamicTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : '22:00'
    }
    if ('dynamicSession' in p) p.dynamicSession = String(p.dynamicSession || '').trim().slice(0, 200)
    if ('dynamicPrompt' in p) p.dynamicPrompt = String(p.dynamicPrompt || '').slice(0, 4000)
    if ('watchInterval' in p) p.watchInterval = Math.max(60, Math.min(Number(p.watchInterval) || 120, 1800))
    if ('watchScope' in p) p.watchScope = ['valley', 'always'].includes(String(p.watchScope)) ? String(p.watchScope) : 'valley'
    // ⭐ 0.10.0：静默时段。时间是 HH:MM，写坏了就退回默认值，别把整段静默变成"从 00:00 到 00:00"
    if ('quietOn' in p) p.quietOn = Boolean(p.quietOn)
    if ('quietMuteWatch' in p) p.quietMuteWatch = Boolean(p.quietMuteWatch)
    for (const [k, 底] of [['quietFrom', '23:00'], ['quietTo', '12:00']]) {
      if (!(k in p)) continue
      const t = String(p[k] || '').trim()
      p[k] = /^([01]\d|2[0-3]):[0-5]\d$/.test(t) ? t : 底
    }
    // ⭐ 0.9.1：schema 里是 string 的字段，先统一成字符串再交给宿主 ——
    //   直接 POST 数字（比如 inboxUids: 22761155）会被 DSH 的 schema 整批拒掉，
    //   同一批里合法的 8 个字段也跟着白写（2026-10-31 有人就这么中过一次）。
    for (const k of ['inboxUids', 'inboxMsg', 'dmUidText', 'mentionName', 'ownerName']) {
      if (k in p) p[k] = Array.isArray(p[k]) ? p[k].join(',') : String(p[k] ?? '')
    }
    return p
  }

  const hostCfg = () => normalize(config, { ...DEFAULTS })       // 宿主那份（schema 校验过、默认值已填）
  // ⭐ savedCfg 会用 DEFAULTS 补齐所有键 —— 所以另留一份「磁盘上真的写过哪些键」。
  //   不这样的话 `saved[k] !== undefined` 永远成立，等于把原生设置页完全废掉。
  const savedKeys = () => {
    try { return new Set(Object.keys(readJson(cfgFile, {}) || {})) } catch { return new Set() }
  }
  const savedCfg = () => normalize(readJson(cfgFile, {}), { ...DEFAULTS })
  const CFG_SIG = ['perDay', 'mentionName', 'dmMode', 'autoComment']   // 靠这几个键认出"哪一行是我们"
  let settingsRow = { at: 0, row: null }
  /**
   * 我们那一行设置表单（拿不到就返回 null ⇒ 一切按 config.json 来）。
   * ⚠️ DSH 自带的「插件设置」页**不需要注册** —— 老代码那句 `ctx.settings.register(...)` 是个不存在的方法，
   *    每次都抛 TypeError、被 catch 吞掉（2026-10-17 读宿主源码 @deepseek-ai/dsh-settings 才明白）：
   *    describe() 自己扫 profile 里**带 volatile 字段**的条目列出来（lib/index.js:413-452），
   *    命名空间 ns **等于 loader 条目的 id**（我们 cordis.patch.yml 里是 `bili-scroll`，不是老注释写的 bili-duty）。
   * 另外两条同样要紧（都是读宿主源码得来的，别再想当然）：
   *    ① `apply(ctx, config)` 收到的 config 就是 fiber.config 本体，volatile 字段一改宿主**就地**改它
   *       （cordis-plugin-loader/src/config/entry.ts：`this.fiber._config = …` + `_commitVolatile()`）⇒
   *       启动时快照的 cfg 永远看不到设置页的改动，用之前得 refreshCfg()。
   *    ② describe() 每行给三层：value（生效值）/ base（继承层）/ user（用户在设置页显式设过的那层）。
   */
  const settingsDesc = (fresh = false) => {
    const t = Date.now()
    // ⭐ 0.9.1：**拿不到行的时候别把 null 粘 3 秒**。
    //   宿主刚 re-apply 的几百毫秒里 describe() 会短暂没有我们这一行，旧代码抓到 null 就缓存 3 秒，
    //   于是这期间的每一次保存都报「没有可写的设置表单」（2026-10-31 有人一天撞了十几次）。
    //   现在只有**成功**的那次缓存 3 秒（挡 UI 轮询），null 只缓存 250ms。
    const 缓存时长 = settingsRow.row ? 3000 : 250
    if (!fresh && t - settingsRow.at < 缓存时长) return settingsRow.row
    let row = null
    try {
      const rows = ctx.settings?.describe?.() || []
      row = rows.find((r) => r?.value && CFG_SIG.every((k) => k in r.value)) || null
    } catch (e) { log(`读 DSH 设置表单失败（不影响跑）：${e?.message ?? e}`) }
    settingsRow = { at: t, row }
    return row
  }
  /**
   * ⭐ 0.7.1 迁移：老的「峰谷自动刷」开关 → 新的三档；老的小时制间隔 → 分钟制。
   *    只在用户**没显式设过新字段**时才换算 —— 老配置不用重设，也不会盖掉新手动设的值。
   */
  const 迁移老配置 = (out, user) => {
    let raw = {}
    try { raw = readJson(cfgFile, {}) || {} } catch { raw = {} }
    const u = user || {}
    const 设过 = (k) => raw[k] !== undefined || u[k] !== undefined
    if (!设过('autoMode')) {
      const 开 = u.peakValley !== undefined ? u.peakValley
        : (raw.peakValley !== undefined ? raw.peakValley : (out.peakValley ? true : undefined))
      if (开 !== undefined) out.autoMode = 开 ? 'valley' : 'manual'
    }
    if (!设过('gapMin')) {
      const 小 = u.gapHours !== undefined ? u.gapHours : raw.gapHours
      if (小 !== undefined && Number(小) > 0) out.gapMin = Math.max(5, Math.min(Math.round(Number(小) * 60), 720))
    }
    return out
  }
  // ⭐ 0.9.1：三个来源打架的探针 —— 同一个键只记一次，用来确定到底哪一层在盖哪一层
  const 报过差异 = new Set()
  const 配置探针 = (盘上, saved, 种子有, 种子, 用户改过, row) => {
    try {
      const 取 = (k) => {
        const a = 盘上.has(k) ? JSON.stringify(saved[k]) : '—'
        const b = 种子有.has(k) ? JSON.stringify(种子[k]) : '—'
        const c = 用户改过.has(k) ? JSON.stringify(row?.value?.[k]) : '—'
        return { a, b, c }
      }
      for (const k of Object.keys(DEFAULTS)) {
        if (报过差异.has(k)) continue
        const { a, b, c } = 取(k)
        const 有效 = [a, b, c].filter((x) => x !== '—')
        if (有效.length >= 2 && new Set(有效).size > 1) {
          报过差异.add(k)
          log(`配置探针：${k} 盘上=${a} 内存种子=${b} 宿主生效值=${c}`)
        }
      }
    } catch (error) {}
  }
  const loadCfg = () => {
    const saved = savedCfg()
    const row = settingsDesc()
    // ⭐ 读回来统一过一遍范围：原生设置页那边我们是钳不到写的（见 clampPatch 的注释）
    if (!row) return clampPatch(迁移老配置(saved, {}))
    const user = row.user || {}
    // 底座：宿主那份「生效值」（标量可靠，默认值也齐）
    const out = normalize(row.value, { ...DEFAULTS })
    // ⚠⚠ 2026-10-31 夜 0.9.1 重写（上一版 0.9.0 只治了标）：
    //   以前把 `apply(ctx, config)` 那份内存对象排在**第一**，理由是「只改 volatile 字段时宿主会就地改它」。
    //   可宿主重新 apply 插件时给的是**另一个对象**，里面可能是上一版的旧值；它一旦盖住刚存进
    //   config.json 的新值，之后**任何一次保存都会把这个旧值写回磁盘** —— 于是值永久弹回。
    //   现在只认一个真相，三层各有各的适用范围，谁都不许顺手覆盖别人：
    //     ① 用户在**原生设置页**显式设过的键（`row.user` 里出现过）→ 宿主那份赢（它就是用户的原话）
    //     ② 否则，`config.json` 里写过这个键 → 盘上那份赢（插件页改的都落在这儿，最不容易是旧的）
    //     ③ 否则，才拿 apply 收到的 config 当**种子**（只用来补「从来没存过」的键）
    const 盘上 = savedKeys()
    // ⭐ 0.9.1：宿主那次写**失败**时（noForm / revision 重试也失败），这个键只能信 config.json。
    //   不然「用户以前在原生页设过」+「这次插件页改了但宿主没写成」两件事一撞，旧值又盖回来。
    const 本地优先 = new Set()
    try {
      const 原 = readJson(cfgFile, {}) || {}
      for (const k of (Array.isArray(原._本地优先) ? 原._本地优先 : [])) 本地优先.add(String(k))
    } catch (error) {}
    const 用户改过 = new Set(
      Object.keys(user).filter((k) => user[k] !== undefined && user[k] !== null),
    )
    let 种子 = {}
    try { 种子 = normalize(config, { ...DEFAULTS }) } catch (error) { 种子 = {} }
    const 种子有 = new Set()
    try {
      for (const k of Object.keys(DEFAULTS)) {
        if (config[k] !== undefined && config[k] !== null) 种子有.add(k)
      }
    } catch (error) {}
    配置探针(盘上, saved, 种子有, 种子, 用户改过, row)
    for (const k of Object.keys(DEFAULTS)) {
      if (本地优先.has(k)) {                 // ①' 宿主那次没写成 → 这个键只信盘上
        if (盘上.has(k)) out[k] = saved[k]
        continue
      }
      if (用户改过.has(k)) continue          // ① 已经就是 row.value 那份，不动
      if (盘上.has(k)) out[k] = saved[k]     // ② 盘上优先于内存种子
      else if (种子有.has(k)) out[k] = 种子[k]  // ③ 兜底种子
    }
    // ⭐ pythonPath 是插件自己管的；DSH 原生设置传来的常是坏值/默认值，config.json 也可能被重置
    //    → 取 config.json；还是默认坏值 'python'（或不存在）时，退回 stateDir 下 venv 的 python
    out.pythonPath = restorePythonPath(saved.pythonPath, join(stateDir, '.venv'), existsSync)
    // ⭐ 这几段提示词：存着空串也补成默认文案 —— 设置页里要「看得见默认」
    if (!String(out.hintPrompt || '').trim()) out.hintPrompt = HINT_TMPL
    if (!String(out.triggerPrompt || '').trim()) out.triggerPrompt = TRIGGER_TMPL
    if (!String(out.commentPrompt || '').trim()) out.commentPrompt = COMMENT_TMPL
    if (!String(out.dynamicPrompt || '').trim()) out.dynamicPrompt = DYNAMIC_TMPL
    return clampPatch(迁移老配置(out, user))
  }
  const cfg = loadCfg()
  // ⭐ 配置是"随时可能被设置页就地改掉"的东西 ⇒ 每个入口用之前重算一遍（cfg 这个对象要一直指向同一份）
  const refreshCfg = () => { Object.assign(cfg, loadCfg()) }
  // ⭐ 0.9.1：只把**这次改动的键**写回磁盘，不再整份覆盖 ——
  //   整份写会把内存里任何一个旧值顺手焊进磁盘（"永久弹回"就是这么来的）。
  const saveCfg = (patch) => {
    const 变 = normalize(patch, cfg)
    Object.assign(cfg, 变)
    try {
      const 旧 = readJson(cfgFile, {}) || {}
      const 只改 = {}
      for (const k of Object.keys(patch || {})) if (k in 变) 只改[k] = 变[k]
      writeJson(cfgFile, { ...旧, ...只改 })
    } catch (error) {
      writeJson(cfgFile, cfg)
    }
  }
  /**
   * ⭐ 同时写一份到宿主：不写的话会出现死结 —— 某个键一旦在原生设置页设过就由宿主说了算，
   *    插件页再改那个键就成了"改了没反应" ✗。写失败不算致命（config.json 那份还在），把话带回给用户。
   */
  const saveCfgHost = async (patch) => {
    // ⭐ 0.9.1：宿主刚 re-apply 的几百毫秒里 describe() 会短暂没有我们这一行。
    //   旧代码一抓不到就判"没有可写的表单"，用户看到保存成功、其实只写进了 config.json。
    //   现在最多等 ~0.6 秒、其间强制重扫几次再判失败。
    const 找行 = async () => {
      const 先 = settingsDesc(false)
      if (先?.ns) return 先
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(r, 150))
        const 再 = settingsDesc(true)
        if (再?.ns) return 再
      }
      return null
    }
    const attempt = async (fresh) => {
      const row = fresh ? await 找行() : (settingsDesc(false) || await 找行())
      if (!row?.ns || typeof ctx.settings?.update !== 'function') {
        throw Object.assign(new Error('DSH 这边没有可写的设置表单（值只落在插件自己的 config.json 里）'), { noForm: true })
      }
      await ctx.settings.update(row.ns, patch, row.revision)
      return row.ns
    }
    try { return { ok: true, ns: await attempt(false) } }
    catch (e) {
      if (!e?.noForm) {   // revision 过期（刚有别人改过）⇒ 重取一次再写
        try { return { ok: true, ns: await attempt(true), retried: true } } catch (e2) { e = e2 }
      }
      log(`写 DSH 设置失败：${e?.message ?? e}`)
      return { ok: false, error: String(e?.message ?? e) }
    }
  }
  /**
   * ⭐ 落配置的**唯一入口**：插件自己那份 config.json + DSH 原生设置页那份，钳完范围一起写。
   *    （2026-10-17 复查修：`saveCfg` + `await saveCfgHost` 这对义务原来在三个调用点各抄一遍 ——
   *      漏掉任何一处，正好就是「设置页改了没反应」那个 bug 本身 ⇒ 收成一个函数。）
   */
  const persistCfg = async (patch) => {
    const clean = clampPatch(patch)
    saveCfg(clean)
    const host = await saveCfgHost(clean)
    // ⚠⚠ 0.9.0：`ctx.settings.update()` 只改磁盘 + 设置页，**不会同步更新 `apply(ctx, config)`
    //   拿到的那个 config 对象**。而 loadCfg() 把「这个对象」排在 config.json 前面（见上面三层），
    //   于是插件页改完值 → 下一次读又被内存里的旧值盖回去（表现就是「所有选项都自己弹回」）。
    //   这里把刚存的值同步进内存那份，两边就不再打架。
    try {
      if (config && typeof config === 'object') Object.assign(config, clean)
    } catch (error) {
      log('同步内存配置失败（只能靠 config.json 那份）：' + String((error && error.message) || error))
    }
    // ⭐ 0.9.1：宿主没写成的时候，这几个键以后只能信 config.json ——
    //   记进 `_本地优先`，读配置时跳过「原生设置页设过就让它赢」那条，否则旧值又会盖回来。
    try {
      const 旧 = readJson(cfgFile, {}) || {}
      const 名单 = new Set(Array.isArray(旧._本地优先) ? 旧._本地优先.map(String) : [])
      for (const k of Object.keys(clean || {})) {
        if (host.ok) 名单.delete(k)
        else 名单.add(k)
      }
      旧._本地优先 = [...名单]
      writeJson(cfgFile, 旧)
    } catch (error) {
      log('记本地优先名单失败（不影响这次保存）：' + String((error && error.message) || error))
    }
    return { clean, host }
  }

  ensureHomeFiles(pluginDir, stateDir, log)

  /* ─────────────── MCP（内部起那个 Python MCP） ─────────────── */

  let mcp = null
  let mcpKey = ''
  const mcpKeyNow = () => `${cfg.pythonPath}|${join(stateDir, 'mcp_server.py')}`

  const ensureMcp = async () => {
    if (mcp?.running && mcpKey === mcpKeyNow()) return mcp
    if (mcp) { mcp.stop(); mcp = null }
    const script = join(stateDir, 'mcp_server.py')
    if (!existsSync(script)) throw new Error(`家里没有 mcp_server.py（应有 ${script}）—— 装上插件后重启一次 dsh 会自动铺好`)
    mcpKey = mcpKeyNow()
    mcp = new McpClient({
      command: cfg.pythonPath || 'python',
      args: [script],
      cwd: stateDir,                     // 凭证落在家里 ✓
      // ⭐ 这个内置的 Python MCP 会往 stdout 打中文（ensure_ascii=False）；
      //    Windows 默认 GBK 的话，中文/emoji 一进管道就可能炸 ⇒ 钉死 UTF-8
      env: pyEnv(),
      log,
    })
    return mcp
  }

  const call = async (toolName, args, opts) => {
    const client = await ensureMcp()
    return client.call(toolName, args, opts)
  }

  const hasCredential = () => existsSync(join(stateDir, 'bili_credential.json'))

  /* ─────────────── 工具 ─────────────── */

  const textOutput = {
    schema: { type: 'object', properties: {}, additionalProperties: true },
    render: (_args, value) => [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  }

  /**
   * 工具返回值一律过一遍这里：**宿主只吃"无损 JSON"**，塞进去任何函数/循环引用/类实例都会报
   * `value is not lossless JSON`（2026-10-14 第一次挂上就撞了一次）。
   */
  const safe = (v) => {
    if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
  }

  /** ⭐ 0.8.5：她自己看过的视频也记一条笔记 —— 卡片墙读的就是这些文件。
   *  ⭐ 她说的是：「我分享他一个视频、让他自己看，那条也应该在刷过的视频里」。
   *  同一天同一个 BV 只写一次（幂等），所以不会和刷B站那一轮重复。 */
  async function 写看过笔记(bvid, 来源, 摘录) {
    const 号 = String(bvid || '').trim()
    if (!/^BV[0-9A-Za-z]{10}$/.test(号)) return false
    if (!cfg.notesOn) return false
    const 笔记夹 = join(outDir, 'reports')
    const 路径 = join(笔记夹, 号 + '-' + dayKey(new Date()) + '.md')
    try { if (existsSync(路径)) return false } catch (e) {}
    try { mkdirSync(笔记夹, { recursive: true }) } catch (e) {}
    let 标题 = ''
    let 封面 = ''
    try {
      const vr = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + 号)
      const vj = await vr.json()
      封面 = String((vj && vj.data && vj.data.pic) || '')
      标题 = String((vj && vj.data && vj.data.title) || '')
    } catch (e) {}
    const 正文 = String(摘录 || '').trim().slice(0, 1500)
    try {
      writeFileSync(路径, '# ' + 号 + String.fromCharCode(10, 10)
        + '> 抓取时间：' + new Date().toISOString() + String.fromCharCode(10)
        + (标题 ? '> 标题：' + 标题.split(String.fromCharCode(10)).join(' ') + String.fromCharCode(10) : '')
        + (封面 ? '> 封面：' + 封面 + String.fromCharCode(10) : '') + String.fromCharCode(10)
        + '### ' + (标题 || ('看过的 ' + 号)) + String.fromCharCode(10)
        + (正文 ? 正文 + String.fromCharCode(10) : ''), 'utf8')
      log('记了一条「她看过的视频」：' + 号 + '（' + (来源 || '她自己看的') + '）')
      return true
    } catch (e) {
      return false
    }
  }

  /** 从工具返回里尽量抠出可读文字（字符串 / {ok,text} / JSON 串都认） */
  function 从结果取文字(结果) {
    try {
      if (typeof 结果 === 'string') {
        try {
          const j = JSON.parse(结果)
          return String((j && (j.text || j.subtitle || j.内容 || j.content)) || 结果)
        } catch (e) { return 结果 }
      }
      if (结果 && typeof 结果 === 'object') return String(结果.text || 结果.subtitle || 结果.内容 || '')
    } catch (e) {}
    return ''
  }

  const tool = (spec) => ctx.tools.register(defineTool({
    ...spec,
    output: textOutput,
    async execute(args, exec) { return safe(await spec.execute(args, exec)) },
  }))

  // 派一个子代理去刷 B 站（spawn 后端 + 可选模型），返回 { ok, report|error }
  // ⭐ 子代理的会话与记录**不由本插件清理**：留着还能回看当时刷了什么，也避免误伤别的会话。
  // ⭐ 这一轮「该发但还没发」的评论：没发评论就不让发私信（模型老跳过评论，只能硬约束）
  let pendingComment = null
  // ⭐ 0.8.5：现在「她自己看的」也会记一条笔记（卡片墙读的就是这些笔记）。
  //   但刷B站那一轮里，子代理会为**每条候选**调 bili_subtitle —— 那不能全记（会把墙刷满没挑中的）。
  //   所以用一个标志：子代理在跑的这一段里，不记「看过的」。
  let 扫描中 = 0

  // ⭐ 2026-10-22「门对门」：从私信转进来的那条，看完**只私信回**，不评论、不 @、不带 BV 号。
  //    从哪条路进来就从哪条路回去 —— 两边都做一遍才是多此一举（主人 2026-10-22 定）。
  function dmReplyHint(owner) {
    const 三连 = (!cfg.tripleMode || cfg.tripleMode === 'off')
      ? '· 顺手点个赞、收藏一下（`bili_triple`，mode 用 like_fav）。'
      : ''
    return [
      '这条是' + owner + '私信转给你的。看完**私信回**对方 —— 用 `bili_send_message`；**不要**发评论、**不要** @，也别去评论区（那是另一条路，别混）。',
      '· 话不用长：讲了什么、值不值得看、你自己怎么看，三句就够。**不用带 BV 号** —— 对方转给你的，对方知道是哪条。',
      三连,
      '· 上面这段说明别念出来，用你自己的话说。',
    ].filter((x) => x !== '').join(String.fromCharCode(10))
  }

  // ⭐ 2026-11-03：老版本 DSH 没有 subagents.startActivation（用户实报：
  //   ctx.subagents.startActivation is not a function）。没有就走老办法 ——
  //   新建一个会话、把提示词递进去、等它说完、再从它自己的日志里把回复捞出来。
  const 家目录 = process.env.DSH_HOME || join(homedir(), '.dsh')

  const 读会话最后一句话 = (sid) => {
    try {
      const 根 = join(家目录, 'sessions')
      for (const ws of readdirSync(根, { withFileTypes: true })) {
        const p = join(根, ws.name, sid, 'session.v4.jsonl.zstd')
        if (!existsSync(p)) continue
        const 缓 = readFileSync(p)
        const 帧们 = []
        for (let i = 0; i + 4 <= 缓.length; i++) {
          if (缓[i] === 0x28 && 缓[i + 1] === 0xb5 && 缓[i + 2] === 0x2f && 缓[i + 3] === 0xfd) 帧们.push(i)
        }
        let 最后 = ''
        for (let k = 0; k < 帧们.length; k++) {
          const 段 = 缓.subarray(帧们[k], k + 1 < 帧们.length ? 帧们[k + 1] : 缓.length)
          let 文 = ''
          try {
            文 = zlib.zstdDecompressSync(段).toString('utf8')
          } catch (e) {
            continue
          }
          for (const 行 of 文.split(String.fromCharCode(10))) {
            if (!行.trim()) continue
            let e
            try {
              e = JSON.parse(行)
            } catch (err) {
              continue
            }
            if (e.type !== 'assistant/message') continue
            const c = e.data && e.data.message && e.data.message.content
            const t = (Array.isArray(c) ? c : []).filter((x) => x && x.type === 'text').map((x) => x.text).join('')
            if (t && t.trim()) 最后 = t
          }
        }
        return 最后
      }
    } catch (e) {}
    return ''
  }

  const 兜底派活 = async (prompt, 子provider, 子model) => {
    if (typeof ctx.agents?.create !== 'function') {
      return { ok: false, error: '这台 DSH 既没有 startActivation，也不能新建会话 —— 派不了' }
    }
    const sid = 'session-' + randomUUID()
    let handle = null
    try {
      handle = await ctx.agents.create({
        sessionId: sid,
        meta: { cwd: stateDir },
        ...(子provider && 子model ? { agentOptions: { provider: 子provider, model: 子model } } : {}),
      })
    } catch (e) {
      return { ok: false, error: '新建会话失败：' + (e?.message ?? e) }
    }
    const agent = handle && handle.agent
    if (!agent || typeof agent.followup !== 'function') {
      try { handle?.dispose?.() } catch (e) {}
      return { ok: false, error: '新会话没起来' }
    }
    let 完了 = false
    const 等 = new Promise((res) => {
      try {
        agent.ctx.on('agent/turn-stopping', () => {
          if (完了) return
          完了 = true
          setTimeout(res, 1200)
        })
      } catch (e) {}
      setTimeout(() => {
        if (!完了) {
          完了 = true
          res()
        }
      }, 15 * 60_000)
    })
    try {
      await agent.followup({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'plugin:bili-scan' },
      })
    } catch (e) {
      try { handle?.dispose?.() } catch (err) {}
      return { ok: false, error: '派活失败：' + (e?.message ?? e) }
    }
    await 等
    // ⚠️ 2026-12-01：这里原来写的是「读会话日志最后一句话」，但真正定义的函数叫
    //    「读会话最后一句话」（少两个字）⇒ 每次走到兜底派活都抛 ReferenceError，
    //    而且这一句没被 try 包住，直接把整条 bili_scan 打成"派子代理失败"。
    let 出 = ''
    try { 出 = 读会话最后一句话(sid) } catch (e) { log('兜底派活：读会话日志失败（' + (e?.message ?? e) + '）') }
    try { handle?.dispose?.() } catch (e) {}
    if (!出) return { ok: false, error: '派出去的会话没交出结果（日志里没找到回复）' }
    return { ok: true, output: 出 }
  }

  const scanWith = async (parent, direction, exec, bvid = '') => {
    const dir = String(direction || '').trim()
      || (Array.isArray(cfg.keywords) ? cfg.keywords.filter(Boolean).join(' ') : '')
      || '最近有什么值得看的'
    if (!parent) return { ok: false, error: '没有可用的会话' }
    if (!ctx.subagents) return { ok: false, error: '这台 DSH 没有子代理能力（缺少 subagents 服务）' }

    // 手动刷不占「每天几条」的额度（那是自动刷的账）；每次最多挑这么几条
    const perRound = Math.max(1, Number(cfg.perScan || 1))

    const owner = String(cfg.ownerName || '你')
    const level = String(cfg.reportLevel || 'full')
    const levelLine = level === 'brief'
      ? '\n\n⚠️ 报告形态：**薄** —— 每条只写一两行（标题 + BV号 + 一句值不值得），不要展开细讲。'
      : (level === 'off'
        ? '\n\n⚠️ 报告形态：**不写详细报告** —— 直接给大肥鱼一段简短的口头总结（挑中哪几条、各自一句），不用逐条展开。'
        : '')
    const 定点 = String(bvid || '').trim()
    // ⭐ 2026-10-22「门对门」：这条 BV 要是从私信转进来的，这一轮就**只私信回** ——
    //    不塞评论块、不欠评论（连带 bili_send_message 那道「先发评论」的闸也不会挡）。
    //    从哪条路进来，就从哪条路回去；两个都做才是多此一举。
    const 私信回话 = Boolean(定点) && isDmShare(定点)
    let prompt = (定点
      ? String(cfg.watchPrompt || WATCH_TMPL).split('{bvid}').join(定点)
      : String(cfg.scanPrompt || SCAN_PROMPT_TMPL))
      .split('{owner}').join(owner)
      .split('{direction}').join(dir)
      .split('{n}').join(String(perRound)) + levelLine
    // ⭐ 0.9.9：把判重表里最近刷过的 BV 直接写进提示词。
    //   光靠插件在轮末「记」不够 —— 搜索接口不会因此少返回一条，
    //   子代理照样会把同一个热门视频再挑一遍。必须**在派活之前就告诉它**别再挑。
    //   定点（看某一条）不加：那条本来就是点名要看的。
    if (!定点) {
      try {
        const 已刷过 = 最近看过的(join(stateDir, 'seen.md'), 40)
        if (已刷过.length) {
          prompt += '\n\n🚫 **下面这些已经刷过了，别再挑**（判重表里记着；再推一遍就是重复推送，是 bug）：'
            + 已刷过.join('、')
        }
      } catch (e) {
        log('读判重表没成（这轮不判重）：' + (e?.message ?? e))
      }
    }

    let run
    扫描中 += 1
    try {
      // ⭐ 2026-10-22：原来这里写死 provider 'apii' —— 别人机器上没这个 provider，
      //    自动刷一派子代理就失败。现在**两个都填了才指定**，留空就跟当前会话用一样的。
      const 子provider = String(cfg.subProvider || '').trim()
      const 子model = String(cfg.subModel || '').trim()
      // ⭐ 这台 DSH 有哪种子代理接口？挨个认（0.9.10）。
      //   rc.1/rc.2 是 `startActivation(spec)`；rc.3 改成了 `startContinuable(spec)`（形状一样）
      //   和一次性用的 `start(name, request)`。以前只认 startActivation，rc.3 上要么走兜底、
      //   要么在接口内部读 `request.parent.id` 时炸（用户实报：Cannot read properties of undefined (reading 'id')）。
      // ⚠ 父会话得是**活着的 Agent**（接口内部要读 parent.id / parent.session）。
      //   拿不到就重问一次 currentInitiator，还不行就走兜底，别把 undefined 递进去。
      let 父 = parent
      if (!会话有身份(父)) {
        try { 父 = ctx.agents?.currentInitiator?.() || 父 } catch (e) {}
      }
      if (!会话有身份(父)) {
        log('没拿到活着的父会话（currentInitiator 空），改用兜底：新建会话派活')
        const 兜2 = await 兜底派活(prompt, 子provider, 子model)
        if (!兜2.ok) {
          扫描中 = Math.max(0, 扫描中 - 1)
          return { ok: false, error: 兜2.error }
        }
        return { ok: true, report: 兜2.output, hint: '' }
      }
      const 基 = {
        provider: 'spawn',
        label: '刷B站：' + dir.slice(0, 20),
        parent: 父,
        prompt: [{ type: 'text', text: prompt }],
        signal: exec?.signal || new AbortController().signal,
        ...(子provider && 子model ? { agentOptions: { provider: 子provider, model: 子model } } : {}),
      }
      // ⭐ 1.0.1：形状挨个试，哪个不抛用哪个。
      //   用户的实测：rc.3 上 `startActivation` 还在，但要的是**扁平 spec**（它内部读 `spec.parent.id`），
      //   传 `{ request: { parent } }` 就等于 parent 是 undefined，直接抛 "reading 'id'"。
      //   所以「扁平」排在「包一层」前面。
      const 接口 = 选子代理接口(ctx.subagents)
      const 试们 = []
      if (接口 === 'continuable') 试们.push('continuable')
      if (接口 === 'activation') 试们.push('activation-flat', 'activation-nested')
      if (接口 === 'start') 试们.push('start')
      let 最后错 = ''
      for (const 模式 of 试们) {
        try {
          if (模式 === 'continuable') {
            run = await ctx.subagents.startContinuable(造子代理参数('continuable', 基))
          } else if (模式 === 'activation-flat' || 模式 === 'activation-nested') {
            run = await ctx.subagents.startActivation(造子代理参数(模式, 基))
          } else if (模式 === 'start') {
            const 参 = 造子代理参数('start', 基)
            run = await ctx.subagents.start(参.名, 参.请求)
          }
          if (run) { log('子代理派活走的是：' + 模式); break }
        } catch (e) {
          最后错 = String(e?.message ?? e)
          log('子代理派活「' + 模式 + '」不行：' + 最后错)
        }
      }
      if (!run) {
        // 所有形状都不行 → 兜底新建会话，别让整个 bili_scan 挂掉
        log('子代理接口都试过了（' + (试们.join(' / ') || '一个都没有') + '），改用兜底：新建会话派活' + (最后错 ? '（最后一句错：' + 最后错 + '）' : ''))
        const 兜3 = await 兜底派活(prompt, 子provider, 子model)
        if (!兜3.ok) {
          扫描中 = Math.max(0, 扫描中 - 1)
          return { ok: false, error: 兜3.error }
        }
        return { ok: true, report: 兜3.output, hint: '' }
      }
    } catch (e) {
      扫描中 = Math.max(0, 扫描中 - 1)
      // ⭐ 2026-12-01：这条 catch 原来只把 message 拼回去、**一个字都不写日志**，
      //    于是出错时 duty.log 里干净得像没事发生，只能靠猜。
      const 栈 = String(e?.stack || '').split(String.fromCharCode(10)).slice(0, 4).join(' | ')
      log('派子代理失败：' + (e?.message ?? e) + (栈 ? '（' + 栈 + '）' : ''))
      return { ok: false, error: '派子代理失败：' + (e?.message ?? e) }
    }
    let result
    try {
      result = await run.result
    } catch (e) {
      try { await run.dispose() } catch {}
      扫描中 = Math.max(0, 扫描中 - 1)
      return { ok: false, error: '子代理跑失败：' + (e?.message ?? e) }
    }
    扫描中 = Math.max(0, 扫描中 - 1)
    const output = (result?.output || []).filter((b) => b && b.type === 'text').map((b) => b.text).join('')
    try { await run.dispose() } catch {}
    if (result?.stopReason !== 'completed') {
      return { ok: false, error: '子代理没正常跑完（' + (result?.stopReason || '未知') + '）' + (result?.diagnostic ? '：' + result.diagnostic : ''), partial: output }
    }
    // 投递提示：让大肥鱼知道接下来要不要发评论/私信（她拿报告后自己决定、自己发）
    // ⚠️ 「每轮最多发几条评论」这个设置项已经去掉（上游用来管自动评论额度，被收件箱取代）。
    //    闸只看：开着自动评论 + 填了要 @ 谁 + 不是「只私信」模式
    const commentOn = Boolean(cfg.autoComment && cfg.mentionName && cfg.dmMode !== 'only') && !私信回话
    // ⚠️ 这个数现在**没有设置项了**（「每轮最多发几条评论」已从设置页去掉，额度概念被收件箱取代），
    //    但下面拼「评论块」和 {commentQuota} 占位符时还在用它 ⇒ 必须定义，否则整条 bili_scan 直接抛
    //    ReferenceError（2026-10-21 用户实测：自动评论关着时刷不起来，就是这个）
    const commentQuota = Math.max(0, Number(cfg.commentPerRound ?? 1))
    if (commentOn) pendingComment = { at: Date.now() }   // 记账：这轮欠一条评论
    const dmOn = Boolean(cfg.dmMode !== 'off' && Number(cfg.dmUid) > 0)
    // ⭐ 2026-10-24：评论「怎么写」交给可改的 commentPrompt；这里只保留**机制性**的话
    //    （用哪个工具、楼中楼别手打 @）—— 那些是必须照做的，不该被改坏
    const 口吻 = COMMENT_STYLES[Math.floor(Math.random() * COMMENT_STYLES.length)]
    const 评论内容 = (String(cfg.commentPrompt || '').trim() || COMMENT_TMPL)
      .split('{owner}').join(owner)
      .split('{mention}').join(String(cfg.mentionName || ''))
      .split('{quota}').join(String(commentQuota))
      .split('{style}').join(口吻)
    const 评论块 = '· **评论区 @（公开！除了 ' + owner + '，别人也看得到）**：这是**发**评论——必须用 `bili_reply` 工具真发一条，**不是**用 `bili_comment` 去读评论（读评论是子代理已经干过的事，跟这一步无关）。**设置里已经开着，直接调 bili_reply 就行，不用传 force**。'
      + String.fromCharCode(10) + 评论内容
      + String.fromCharCode(10) + '  · 回别人的评论（楼中楼）就别手打 @ 了，B站 会自己加「回复 @某某」。'
    const 私信块 = '· **私信（只 ' + owner + ' 一个人看）**：用 bili_send_message 发**详细版**——开头先叫一声「' + owner + '，」再往下说；标题、BV号、视频讲了啥都可以细说，给 UID ' + Number(cfg.dmUid) + '。'
    const 都要块 = '⚠️ **这两件都要做，别只做一件**：先调 `bili_reply` 把评论 @ 发了，再调 `bili_send_message` 发私信（没发评论之前，私信会被拒）。'
    const 都不要块 = '报告拿给你了，你自己看着跟' + owner + '聊。'
    // ⭐ 2026-10-21：投递提示改成「模板常驻」（设置页里显示的就是默认文案，不是留空）
    const hintTpl = String(cfg.hintPrompt || '').trim() || HINT_TMPL
    // ⭐ 私信转进来的那条：回法另写一套（只私信、不评论、不带 BV），不走上面那套模板
    const hint = (私信回话 ? dmReplyHint(owner) : hintTpl)
      .split('{owner}').join(owner)
      .split('{mention}').join(String(cfg.mentionName || ''))
      .split('{commentQuota}').join(String(commentQuota))
      .split('{uid}').join(String(Number(cfg.dmUid) || 0))
      .split('{commentBlock}').join(commentOn ? 评论块 : '')
      .split('{dmBlock}').join(dmOn ? 私信块 : '')
      .split('{bothBlock}').join(commentOn && dmOn ? 都要块 : '')
      .split('{noneBlock}').join(!commentOn && !dmOn ? 都不要块 : '')
      // 占位符留空后会剩下空行，收一下
      .replace(/\n{3,}/g, '\n\n')
      .split('\n').filter((x) => x.trim() !== '').join('\n')
    // ⭐ 每一轮的报告都写回报告文件（设置页「看报告」能回看）；「日报写多细=不写」时跳过
    if (level !== 'off') {
      try {
        // 同一份 output 已写过就跳过，避免同轮重试/二次收尾把同一段报告叠成两份。
        const rpt = reportFileOf()
        const txt = String(output || '')
        let has = false
        try { has = txt.length > 0 && readFileSync(rpt, 'utf8').includes(txt.trim()) } catch { has = false }
        if (!has) appendFileSync(rpt, '\n\n---\n\n' + output + '\n', 'utf8')
      } catch {}
    }
    // ⭐ 2026-10-22：抠出这一轮挑中的 BV —— ① 记「最值得的那条」（三连要用）
    //    ② 每条写一份笔记（reports/<BV>-<日期>.md），以后能查「这条看过没、当时怎么说的」
    try {
      const bvs = []
      for (const line of String(output).split(String.fromCharCode(10))) {
        const m = /^#{1,6}\s*(BV[0-9A-Za-z]{10})/.exec(line.trim())
        if (m && bvs.indexOf(m[1]) < 0) bvs.push(m[1])
      }
      if (bvs.length) {
        const st = readJson(dutyStateFile, {})
        st.lastTopBvid = bvs[0]
        st.lastTopAt = new Date().toISOString()
        st.lastBvs = bvs.slice(0, 20)
        writeJson(dutyStateFile, st)
        log('这一轮挑中 ' + bvs.length + ' 条，最值得的是 ' + bvs[0])
        // ⭐ 0.9.7：**插件自己**把这一轮看过的视频记进判重表。
        //   以前「## 看过的视频」这一节从来没人写（提示词只交代了"读"和"记评论"），
        //   表一直是空的 ⇒ 判重等于没有，每轮都从头挑。
        try {
          // 只记**这一轮真刷出来（写进报告）的**那几条；搜出来但没挑中的不记 ——
          // 那几条里可能就有好东西，下一轮还该有机会。
          const 新记 = 记刷过的(join(stateDir, 'seen.md'), bvs, new Date().toISOString().slice(0, 10))
          if (新记.length) log('判重表记下 ' + 新记.length + ' 条刷过的视频')
        } catch (e) {
          log('往判重表记「刷过的」没成：' + (e && e.message ? e.message : e))
        }
        if (cfg.notesOn) {
          const 笔记夹 = join(outDir, 'reports')
          try { mkdirSync(笔记夹, { recursive: true }) } catch (e) {}
          const 段们 = String(output).split(/^#{1,6}\s*(?=BV)/m)
          for (const 段 of 段们) {
            const m = /^(BV[0-9A-Za-z]{10})/.exec(段.trim())
            if (!m) continue
            const 路径 = join(笔记夹, m[1] + '-' + dayKey(new Date()) + '.md')
            // ⭐ 顺手取标题 + 封面（B站 公开接口，不用登录）；取不到就留空，不影响笔记
            //    2026-10-22：标题以前靠正文里有没有「**标题**：」—— 定点看一条那类报告不写，
            //    卡片就成了「(没标题)」。现在直接从接口拿真标题写进笔记头，怎么都补得上。
            let 封面 = ''
            let 标题 = ''
            try {
              const vr = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + m[1])
              const vj = await vr.json()
              封面 = String((vj && vj.data && vj.data.pic) || '')
              标题 = String((vj && vj.data && vj.data.title) || '')
            } catch (e) {}
            try {
              writeFileSync(路径, '# ' + m[1] + String.fromCharCode(10, 10)
                + '> 抓取时间：' + new Date().toISOString() + String.fromCharCode(10)
                + '> 来源：自动刷 B 站第 ' + (Number(st.count) || 0) + ' 轮' + String.fromCharCode(10)
                + (标题 ? '> 标题：' + 标题.split(String.fromCharCode(10)).join(' ') + String.fromCharCode(10) : '')
                + (封面 ? '> 封面：' + 封面 + String.fromCharCode(10) : '') + String.fromCharCode(10)
                + '### ' + 段.trim() + String.fromCharCode(10), 'utf8')
            } catch (e) {}
          }
          log('笔记写好了：' + 笔记夹 + '（' + bvs.length + ' 条）')
        }
      }
    } catch (e) { log('记笔记/记最值得那条失败（不影响这一轮）：' + (e?.message ?? e)) }

    // ⭐ 三连：设置里选了模式，宿主就把**报告里标了「值得看」的**那几条点上（2026-10-22）
    //    为什么放宿主：不靠模型想起来；而且「哪几条值得看」报告里已经写着了。
    //    范围：只点标了「值得看」的（没标就退回「这一轮挑中的全部」，最多 5 条）；
    //    ⚠️ 三连模式会花硬币（每条 1~2 枚），所以一定要有条数上限。
    let 三连结果 = ''
    try {
      if (cfg.tripleMode && cfg.tripleMode !== 'off') {
        const st2 = readJson(dutyStateFile, {})
        const 全 = Array.isArray(st2.lastBvs) ? st2.lastBvs.slice(0, 5) : []
        // 从报告里找「档位：值得看」那几段对应的 BV
        const 值得看 = []
        for (const 段 of String(output).split(/^#{1,6}\s*(?=BV)/m)) {
          const m = /^(BV[0-9A-Za-z]{10})/.exec(段.trim())
          if (!m) continue
          if (/档位[：:]\s*值得看/.test(段)) 值得看.push(m[1])
        }
        const 目标们 = (值得看.length ? 值得看 : 全).slice(0, 5)
        if (!目标们.length) {
          log('三连：这一轮没抠到 BV，跳过')
        } else {
          const 做了 = []
          for (const bv of 目标们) {
            try {
              const r = await call('bili_triple', { bvid: bv, mode: cfg.tripleMode, coin_num: Number(cfg.tripleCoin) || 1 })
              let ok = false
              try {
                const j = typeof r === 'string' ? JSON.parse(r) : r
                ok = Boolean(j && j.ok)
              } catch (e) {}
              log('三连（' + cfg.tripleMode + '）→ ' + bv + '：' + String(r).slice(0, 160))
              if (ok) 做了.push(bv)
            } catch (e) { log('三连 ' + bv + ' 失败（跳过）：' + (e?.message ?? e)) }
          }
          if (做了.length) 三连结果 = '点了 ' + 做了.length + ' 条（' + 做了.join('、') + '）'
          log('三连收工：' + (三连结果 || '一条都没成'))
        }
      }
    } catch (e) { log('三连那段出错（不影响报告）：' + (e?.message ?? e)) }

    return { ok: true, report: output, hint: 三连结果 ? (hint + String.fromCharCode(10) + '（报告里值得看的那几条，我顺手点过了：' + 三连结果 + '）') : hint }
  }

  const doScan = async (direction, exec, bvid = '') => {
    const parent = ctx.agents?.currentInitiator?.()
    if (!parent) return { ok: false, error: '没拿到发起刷 B 站的会话（要在对话里用）' }
    return scanWith(parent, direction, exec, bvid)
  }

  tool({
    name: 'bili_scan',
    description: '派一个子代理去刷 B 站：按你想看的方向搜视频、读字幕原文、把值得的挑出来，看完把内容汇报给你。\n'
      + '大肥鱼（或你）说「帮我刷下 XX 方向」就能触发；子代理模型可在设置页选。'
      + '如果只想看**某一条**（比如使用者 @ 你的、或私信转给你的），传 bvid —— 那就只读那一条，不搜不挑。',
    parameters: {
      direction: { type: 'string', description: '想刷什么方向 / 主题 / 关键词，一句话或几个词' },
      bvid: { type: 'string', description: '可选。给了 BV号就是「定点看这一条」（@ 我的、或私信转给我的那条）：只看它、不搜不挑' },
    },
    async execute(args, exec) {
      return doScan(args?.direction, exec, String(args?.bvid ?? '').trim())
    },
  })

  tool({
    name: 'bili_whoami',
    description: '看 B站 那边登录的是谁（凭证是否有效、昵称、mid）。第一次用要先在「刷B站」设置页里扫码登录。',
    parameters: {},
    async execute() {
      if (!hasCredential()) {
        return { ok: false, loggedIn: false, hint: '还没登录：去 dsh 设置页的「刷B站」里点「扫码登录」（凭证会存在插件自己的家目录里）' }
      }
      const r = await call('bili_check_credential', {})
      return { ok: true, ...(typeof r === 'object' ? r : { raw: r }) }
    },
  })

  tool({
    name: 'bili_search',
    description: '搜 B站 视频（可排序）。返回标题 / BV号 / 播放量 / UP / 时长 等。\n'
      + '⚠️ 刷一轮的用法：搜近 7 天的、按播放或最新都行，然后**读字幕原文**再判断（别看摘要下结论）。',
    parameters: {
      keyword: { type: 'string', description: '搜索关键词' },
      num: { type: 'number', description: '返回几条（默认 10，最大 50）' },
      order: { type: 'string', description: 'totalrank=综合（默认）/ click=播放 / pubdate=最新 / dm=弹幕' },
    },
    async execute(args) {
      refreshCfg()
      const num = Math.max(1, Math.min(Number(args.num) || 10, 50))
      const minViews = Math.max(0, Number(cfg.minViews || 0))
      const minAgeDays = Math.max(0, Number(cfg.minAgeDays || 0))
      const filtering = Boolean(minViews || minAgeDays)
      // ⭐ 有门槛时多抓几倍再筛：不然筛完可能一条不剩，子代理会以为"搜不到"
      const raw = await call('bili_search', {
        keyword: String(args.keyword ?? ''),
        num: filtering ? Math.min(50, num * 4) : num,
        order: String(args.order || 'totalrank'),
      })
      // ⭐ 硬门槛（设置页里的「最低播放量」「至少发布几天」）：在**工具层**就把垃圾滤掉，
      //    子代理根本看不到 —— 比在提示词里嘱咐它"别选低播放量的"可靠得多。
      if (!filtering) return raw
      try {
        // ⚠️ mcp.call() **已经 JSON.parse 过**了，这里拿到的是对象；再 parse 一次会抛，
        //    然后被下面的 catch 吞掉 ⇒ 门槛看起来"完全没生效"（2026-10-20 真踩到，别删这段注释）
        const obj = typeof raw === 'string' ? JSON.parse(raw) : raw
        if (!obj || !Array.isArray(obj.videos)) return raw
        const nowSec = Date.now() / 1000
        const kept = []
        let dropViews = 0
        let dropAge = 0
        for (const v of obj.videos) {
          if (minViews && Number(v.play || 0) < minViews) { dropViews++; continue }
          if (minAgeDays && Number(v.pubdate || 0) > nowSec - minAgeDays * 86400) { dropAge++; continue }
          kept.push(v)
        }
        const note = []
        if (minViews) note.push('播放量 < ' + minViews + ' 的排除 ' + dropViews + ' 条')
        if (minAgeDays) note.push('发布不足 ' + minAgeDays + ' 天的排除 ' + dropAge + ' 条')
        obj.videos = kept.slice(0, num)
        obj.count = obj.videos.length
        obj.filtered = note.join('；')
        // 留一行日志：以后"门槛有没有生效"直接在 duty.log 里看得见，不用再猜
        try { log('搜索门槛生效：' + (obj.filtered || '无') + '（返回 ' + obj.count + ' 条）') } catch (e) {}
        return obj
      } catch (e) {
        // 过滤失败绝不静默：退回不过滤，但日志里必须留痕
        try { log('门槛过滤失败（已退回不过滤）：' + (e?.message ?? e)) } catch (e2) {}
        return raw
      }
    },
  })

  tool({
    name: 'bili_subtitle',
    description: '取一个视频的字幕（AI 字幕）全文。**判断内容就靠它** —— 没有字幕的，直接跳过这条。',
    parameters: { bvid: { type: 'string', description: 'BV号' } },
    async execute(args) {
      const 号 = String(args?.bvid ?? '').trim()
      const 结果 = await call('bili_subtitle', { bvid: 号 })
      // ⭐ 0.8.5：不在刷B站那一轮里 = 这是她自己看的（比如你分享给她、让她亲眼看）
      //    → 顺手记一条，卡片墙上就有它。
      try {
        if (扫描中 === 0) void 写看过笔记(号, '她自己看的（分享/点名让我看）', 从结果取文字(结果).slice(0, 800))

      } catch (e) {}
      return 结果
    },
  })

  tool({
    name: 'bili_comments',
    description: '取一个视频的热门评论（含点赞/回复数）。刷一轮时顺手翻一眼，看值不值得占用使用者一次注意力。',
    parameters: {
      bvid: { type: 'string', description: 'BV号' },
      num: { type: 'number', description: '取几条（默认 30）' },
    },
    async execute(args) {
      return call('bili_comments', { bvid: String(args.bvid ?? ''), num: Math.max(1, Number(args.num) || 30) })
    },
  })

  tool({
    name: 'bili_reply',
    description: '在视频下发一条评论，或回复某条评论（楼中楼）。短、干净、像人说的话。\n'
      + '⚠️ 回复别人的评论时**正文里不要手打 @** —— B站会自己加「回复 @某某」，你再加一遍就重复了。\n'
      + '🔴 **自己发新评论**（不带 rpid）：正文末尾**必须亲手带上「@要 @ 谁」** —— B站 新评论**不会**自动加 @，不写就没有。\n'
      + '⚠️ 而**回别人的评论 / 楼中楼**（带 rpid）时，正文里**不要手打 @** —— B站 会自己加「回复 @某某」。\n'
      + '✅ 设置里开着「自动评论并 @ 你」、并且填了「要 @ 谁」时，**直接调就行，不用传 force**。\n'
      + '🔴 只有设置没开时才会拒绝；那种情况下要发才传 force: true。',
    parameters: {
      bvid: { type: 'string', description: 'BV号' },
      text: { type: 'string', description: '评论正文（短、干净、纯文本 @；别写敏感词）' },
      rpid: { type: 'number', description: '要回复的评论 id（0/不填 = 发新评论）。带了 rpid 就是"回别人"，**不受自动评论那套闸限制**' },
      root: { type: 'number', description: '楼中楼才填：楼层根评论 id（回复一级评论不用填）。正文里**不要**手打 @，B站会自己加「回复 @某某」' },
      force: { type: 'boolean', description: '本人当场让你发的，传 true 越过"自动评论关着"的闸' },
    },
    async execute(args) {
      // dmMode==='only' 时本轮根本不该发公开评论；「每轮最多发几条评论」填 0 也一条都不发 —— 工具层一并挡掉（除非当场 force）
      // ⭐ 但**带 rpid 的回复（楼中楼）不走这套闸**：那是在回别人说的话，不是「自动发评论去 @ 谁」。
      //    （2026-10-21：不加这条的话，dmMode=only 的人永远回不了别人的评论，只能每次手带 force）
      refreshCfg()
      const 是回复 = Math.max(0, Number(args.rpid) || 0) > 0
      const commentOn = Boolean(cfg.autoComment && cfg.mentionName && cfg.dmMode !== 'only')
      if (!commentOn && !args.force && !是回复) {
        return {
          ok: false,
          blocked: true,
          hint: cfg.dmMode === 'only'
            ? '现在是「只私信」模式（dmMode=only）—— 规定不发公开评论，改成用 bili_send_message 私信。确实要发时传 force: true。'
            : '要发评论得满足：开着「自动评论并 @ 你」、并填了「要 @ 谁」。或者本人当场让你发时传 force: true。',
        }
      }
      const r = await call('bili_reply', {
        bvid: String(args.bvid ?? ''),
        text: String(args.text ?? ''),
        rpid: Number(args.rpid) || 0,
        root: Math.max(0, Number(args.root) || 0),
      })
      pendingComment = null   // 发过（无论成败）就不再卡私信
      // ⭐ 回完了就把那条 @ / 回复标成已处理 —— 「同一条只提醒一次」靠这里生效
      try {
        const j = typeof r === 'string' ? JSON.parse(r) : r
        if (j && j.success) markInboxReplied(String(args.bvid ?? ''), Number(args.rpid) || 0)
      } catch (e) { /* 记账失败不影响回复本身 */ }
      return r
    },
  })

  tool({
    name: 'bili_triple',
    description: '给一个视频点赞 / 投币 / 收藏 / 一键三连。\n'
      + '不传 bvid 就是「这一轮报告里排第一的那条」（最值得的那条）。\n'
      + 'mode 不传就按设置里的「三连模式」。⚠️ 投币会**花账号里的硬币**，点过的会跳过、不重复。\n'
      + '设置里三连模式是 off 时，这个工具会拒绝（要动就先去设置里选一个）。',
    parameters: {
      bvid: { type: 'string', description: 'BV号；不填 = 这一轮最值得的那条' },
      mode: { type: 'string', description: 'like=只点赞 / coin=只投币 / fav=只收藏 / like_fav=点赞+收藏 / triple=一键三连；不填 = 按设置' },
      coinNum: { type: 'number', description: '投币枚数 1 或 2（默认按设置）' },
    },
    async execute(args) {
      let bvid = String(args?.bvid ?? '').trim()
      if (!bvid) {
        const st = readJson(dutyStateFile, {})
        bvid = String(st.lastTopBvid || '').trim()
        if (!bvid) return '还没有「这一轮挑中的视频」—— 先跑一轮 bili_scan'
      }
      const mode = String(args?.mode ?? '').trim() || String(cfg.tripleMode || 'off')
      if (mode === 'off') return '设置里的「三连模式」是关着的（off）—— 要动就先去设置里选一个'
      const coin = Math.max(1, Math.min(Number(args?.coinNum ?? cfg.tripleCoin ?? 1) || 1, 2))
      log('三连：' + bvid + ' mode=' + mode + ' coin=' + coin)
      const 结果 = await call('bili_triple', { bvid: bvid, mode: mode, coin_num: coin })
      try {
        if (扫描中 === 0) void 写看过笔记(bvid, '她点了三连（' + mode + '）', '')

      } catch (e) {}
      return 结果
    },
  })

  tool({
    name: 'bili_send_message',
    description: '给某人发 B 站私信（把这一轮刷到的好东西私信给他）。用于「只私信 / 评论+私信」模式，让大肥鱼亲自把结果私下递过去。\n'
      + '🔴 安全闸：设置里「投递方式」得不是 off、且填了私信 UID，否则拒绝（本人当场让你发时传 force: true）。\n'
      + '⚠️ 私信是写给「人」看的：干净的人话，别出现设置名/内部术语；实测 500 字符就顶，别太长。',
    parameters: {
      text: { type: 'string', description: '私信正文（干净的人话、不含内部术语，控制 500 字内）' },
      uid: { type: 'number', description: '发给谁（B站 UID 数字；不填用设置里的 dmUid）' },
      force: { type: 'boolean', description: '本人当场让你发的，传 true 越过安全闸' },
    },
    async execute(args) {
      refreshCfg()
      const dmOn = Boolean(cfg.dmMode !== 'off' && Number(cfg.dmUid) > 0)
      const uid = Number(args.uid) || Number(cfg.dmUid) || 0
      if (!dmOn && !args.force) {
        return { ok: false, blocked: true, hint: '私信要发得先满足：设置里「投递方式」设成只私信/都发、并填了私信 UID。或者本人当场让你发时传 force: true。' }
      }
      if (!uid) return { ok: false, blocked: true, hint: '没有收件人 UID：在设置里填「私信发给谁」，或调用时传 uid。' }
      // ⭐ 硬约束：这一轮还欠着评论就先别发私信 —— 先调 bili_reply 把评论发了
      const commentOnNow = Boolean(cfg.autoComment && cfg.mentionName && cfg.dmMode !== 'only')
      // ⭐ 这道闸**故意不看 args.force**：模型会习惯性带 force: true 把它绕过去（2026-10-19 实测 7/7 轮全带）。
      //    评论"调过就算"（成败都清 pendingComment），所以不会把它锁死。
      if (commentOnNow && pendingComment && Date.now() - pendingComment.at < 15 * 60 * 1000) {
        return { ok: false, blocked: true, hint: '这一轮还没发评论：先调 bili_reply 在视频下留一条简短评论 @ 一下（设置里已经开着，直接发、不用 force），发完再回来发私信。' }
      }
      return call('bili_send_message', { receiver_uid: uid, text: String(args.text || '') })
    },
  })

  /* ⭐ 发公开动态（2026-10-25 主人要的）：拿**自己号在主页对外说话**，比评论更显眼 ⇒
   *    默认关，设置里「允许发公开动态」开了才发；另外两道硬闸（每天几条 / 隔几分钟，
   *    按设置里的 dynamicPerDay / dynamicGapMin，1–10 与 1–720）是防模型一激动连着刷屏 ——
   *    这两道**不认 force**，跟私信那道"欠评论"的闸同一个道理。 */
  tool({
    name: 'bili_send_dynamic',
    description: '在**自己的 B站 主页**发一条公开动态（所有人都刷得到，不只是你的粉丝）。\n'
      + '拿真刷到的东西 + 你自己的看法写：具体、有 BV 号、像人说的话，别写成公告或通稿。\n'
      + '⚠️ 正文带上 BV 号，别人才找得到原视频。\n'
      + '🔴 安全闸：设置里「允许发公开动态」开着才能发；没开时**本人当场让你发**才传 force: true。\n'
      + '额度按设置里那两项来（默认一天 3 条、两条之间至少隔 10 分钟；这两道闸 force 也绕不过去）。',
    parameters: {
      text: { type: 'string', description: '动态正文（人话；可带 BV 号、[doge] 这类表情）' },
      images: { type: 'string', description: '可选：配图，本地路径或 http(s) 链接，多个用换行/逗号分隔，最多 9 张' },
      topicId: { type: 'number', description: '可选：话题 id（0 / 不填 = 不带话题）' },
      scheduleTime: { type: 'number', description: '可选：B站 定时发布的 Unix 时间戳（秒）；0 / 不填 = 立刻发' },
      force: { type: 'boolean', description: '本人当场让你发的，传 true 越过「允许发公开动态」那道闸' },
    },
    async execute(args) {
      refreshCfg()
      if (!cfg.dynamicOn && !args.force) {
        return {
          ok: false,
          blocked: true,
          hint: '发公开动态得先开「允许发公开动态」（bili_config 传 {"dynamicOn":true}，或在 DSH 的插件设置里打开）。或者本人当场让你发时传 force: true。',
        }
      }
      const text = String(args.text ?? '').trim()
      if (!text) return { ok: false, blocked: true, hint: '正文不能空 —— 动态至少得有一句话。' }

      // 硬闸：每天几条 + 两条间隔几分钟，都按设置来（记在 state.json，跨轮次/跨会话都算数）
      const 每日上限 = Math.max(1, Math.min(Number(cfg.dynamicPerDay) || 3, 10))
      const 间隔分钟 = Math.max(1, Math.min(Number(cfg.dynamicGapMin) || 10, 720))
      const st = readJson(dutyStateFile, {})
      const today = dayKey()
      const 今天几条 = st.dynDay === today ? Number(st.dynCount || 0) : 0
      const 上一条在 = Number(st.dynAt || 0)
      if (今天几条 >= 每日上限)
        return { ok: false, blocked: true, hint: `今天已经发过 ${今天几条} 条动态了（上限 ${每日上限} 条）—— 够了，明天再说。额度可在设置里改。` }
      const 刚发过 = 上一条在 && Date.now() - 上一条在 < 间隔分钟 * 60 * 1000
      if (刚发过) {
        const 还差 = Math.ceil((间隔分钟 * 60 * 1000 - (Date.now() - 上一条在)) / 60000)
        return { ok: false, blocked: true, hint: `刚发过一条，还要等约 ${还差} 分钟（间隔 ${间隔分钟} 分钟）—— 别连着刷屏。` }
      }

      const imgs = String(args.images ?? '')
        .split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean).slice(0, 9)
      log(`发动态：${text.slice(0, 40)}${imgs.length ? `（${imgs.length} 张图）` : ''}`)
      const r = await call('bili_send_dynamic', {
        text,
        images: imgs,
        topic_id: Math.max(0, Number(args.topicId) || 0),
        schedule_time: Math.max(0, Number(args.scheduleTime) || 0),
      })
      // 发成了才记账；没发成（风控/没权限）不占当天的额度。
      // ⚠️ 只写 dyn* 三个键，**别碰 `day`** —— 那是刷站额度用的，碰了会把昨天的 picked 算成今天的。
      let 成功 = false
      try { 成功 = Boolean((typeof r === 'string' ? JSON.parse(r) : r)?.success) } catch { 成功 = false }
      if (成功) {
        const cur = readJson(dutyStateFile, {})
        writeJson(dutyStateFile, { ...cur, dynDay: today, dynCount: 今天几条 + 1, dynAt: Date.now() })
      }
      return r
    },
  })

  tool({
    name: 'bili_status',
    description: '看它今天的状态：跑了没跑、挑了几条、额度剩多少、报告在哪、登录过没有、下次窗口什么时候开。',
    parameters: {},
    async execute() {
      refreshCfg()
      const st = readJson(join(stateDir, 'state.json'), {})
      const now = new Date()
      return {
        ok: true,
        today: dayKey(now),
        // ⭐ 额度只有一个口径：**今天自动刷了几轮**（手动跑不占额度）
        autoRoundsToday: countPickedToday(now),
        autoRoundsLeft: Math.max(0, Number(cfg.perDay || 0) - countPickedToday(now)),
        videosToday: countPicks(reportFileOf(now)),   // 今天报告里真挑到几条（含手动轮的）
        perDay: cfg.perDay,
        windows: Object.fromEntries(Object.entries(WINDOWS).map(([k, w]) => [k, {
          label: w.label, start: w.start, end: w.end,
          switchOn: Boolean(cfg[k]),
          opening: inValley(now, w),
        }])),
        autoMode: 自动模式(),
        gapMin: Math.max(5, Number(cfg.gapMin) || 180),
        peakValley: cfg.peakValley,
        autoComment: cfg.autoComment,
        dmMode: cfg.dmMode,
        dmUid: Number(cfg.dmUid) || 0,
        loggedIn: hasCredential(),
        home: stateDir,
        report: join(outDir, `${dayKey(now)}.md`),
      }
    },
  })

  tool({
    name: 'bili_login_start',
    description: '开始 B站 扫码登录：出二维码（画成 PNG 存在插件家目录里，返回路径）和一个 key。\n'
      + '用法：拿到 PNG 后用 `present` 把它推给本人（手机 B站 → 我的 → 扫一扫），再用 `bili_login_poll` 轮询。\n'
      + '⚠️ 二维码大约 180 秒有效，出码要马上递过去；手机上确认时选「记住我」那种长期登录。',
    parameters: {},
    async execute() {
      const { key, url } = await loginStart()
      const png = await renderQrPng(cfg.pythonPath, stateDir, url)
      return {
        ok: true, key, url, png,
        hint: png ? '用 present 把这张 PNG 推给本人扫；扫完调 bili_login_poll' : '没画出 PNG：先去设置里点「建 venv 装依赖」（venv 里要有 qrcode）',
      }
    },
  })

  tool({
    name: 'bili_login_poll',
    description: '查扫码结果：waiting 还没扫 / scanned 扫了待确认 / ok 成功 / expired 过期。'
      + '成功时会自动把凭证写进插件家目录的 `bili_credential.json`（MCP 认的那四个字段）。',
    parameters: { key: { type: 'string', description: 'bili_login_start 给的那个 key' } },
    async execute(args) {
      const r = await loginPoll(String(args.key ?? ''))
      if (r.state === 'ok') {
        const file = saveCredential(stateDir, r.credential)
        log(`登录成功，凭证已写入 ${file}`)
        return { ok: true, state: 'ok', file }
      }
      return { ok: r.state !== 'unknown', state: r.state, code: r.code, message: r.message }
    },
  })

  tool({
    name: 'bili_setup',
    description: '给刷B站装运行环境：在插件家目录建一个**独立 venv**、装上那个 Python MCP 的依赖，装完自动把 `pythonPath` 指过去。\n'
      + '**第一次用之前跑一次**。⭐ 它**起完就返回、不等装完**（几分钟的活），进度看家目录里的 `install.log`。',
    parameters: {},
    async execute() { return runInstall() },
  })

  tool({
    name: 'bili_config',
    description: '读 / 改「刷B站」的设置。不给 `patch` 就是读；给了就改（只认 schema 里的字段）。\n'
      + '例：`{"perDay":5,"peakValley":true,"noon":true,"night":true,"autoComment":false,"perScan":1}`；'
      + '私信投递：`{"dmMode":"only","dmUid":12345678}`（dmMode = off / only / both）；'
      + '看 @ 和回复：`{"inboxOn":true,"inboxOnceOnly":true,"inboxMaxRemind":2}`；'
      + '有人找我就马上告诉你：`{"watchOn":true,"watchDm":true,"watchAt":true,"watchInterval":120,"watchScope":"valley"}`'
      + '（watchScope = valley 只在谷时 / always 全天；watchInterval 60–1800 秒）；'
      + '允许发公开动态：`{"dynamicOn":true}`（默认关）；额度：`{"dynamicPerDay":3,"dynamicGapMin":10}`（每天几条 1–10 / 隔几分钟 1–720）；'
      + '静默时段：`{"quietOn":true,"quietFrom":"23:00","quietTo":"12:00","quietMuteWatch":true}`'
      + '（这段时间里一轮都不跑、额度也不扣；可以跨零点；quietMuteWatch = 连「有人找我就马上告诉你」也一起停）。',
    parameters: { patch: { type: 'object', additionalProperties: true, description: '要改的字段（可省）' } },
    async execute(args) {
      let host = null
      if (args?.patch && typeof args.patch === 'object' && !Array.isArray(args.patch)) {
        // ⭐ 设置页显式设过的键以宿主为准 ⇒ 必须跟着写一份，否则"改了没反应"（钳范围也在这里）
        host = (await persistCfg(args.patch)).host
      }
      return { ok: true, config: cfg, windows: WINDOWS, home: stateDir, venvReady: venvReadyNow(), host }
    },
  })

  /* ─────────────── 跑一轮（跟老方案同一条路：dsh --profile headless <prompt>） ─────────────── */

  const dutyStateFile = join(stateDir, 'state.json')
  const bumpState = (patch) => {
    const st = readJson(dutyStateFile, {})
    const today = dayKey()
    if (st.day !== today) { st.day = today; st.count = 0; st.picked = 0; st.windows = {} }
    writeJson(dutyStateFile, { ...st, ...patch })
    return st
  }

  /* ⭐ 「定量刷」承诺的是**每天挑几条**（2026-10-16 审查修 H1：原来 st.count 从没自增过，
   *   tick 那道 `count >= perDay` 的闸形同虚设 ⇒ noon + night 两个窗口各跑满一轮，
   *   后一轮还会把前一轮的报告覆盖掉）。
   *   数哪儿？数**今天的报告**里那些 `### BV号` 标题行（章程写死了这个格式）。
   *   ⚠️ 为什么不数「报告里出现的所有 BV」（2026-10-17 复查修的）：报告里还会出现**没挑中**的 BV ——
   *     「因无字幕跳过 N 条」那行、评论区里别人问起的视频、"判重表读不到"的说明 —— 全算进去的话，
   *     perDay 默认 5 ⇒ 一轮里出现 5 个 BV 就把当天额度吃光 ⇒ **傍晚那轮直接不跑** ✗。
   *   ⚠️ 围栏 ``` 里的内容一律不看：那一轮没写报告时 stubReportIfMissing 会把 duty.log 尾部贴进报告，
   *     那里面的 BV 是"看过的"，不是"挑出来的"。
   *   ⚠️ 数不出来（章程那条格式没照做）就当 0 条 —— 宁可少算（顶多多跑一轮、额度也写在提示词里），
   *     也别把"提到过"算成"挑中"（那会让使用者当天再也拿不到内容）✓。 */
  const PICK_RE = /^#{2,3}[ \t]*(BV[0-9A-Za-z]{10})/gm
  const reportFileOf = (now = new Date()) => join(outDir, `${dayKey(now)}.md`)
  const countPicks = (file) => {
    try {
      const text = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '')
      const ids = new Set()
      for (const m of text.matchAll(PICK_RE)) ids.add(m[1])
      return ids.size
    } catch { return 0 }
  }
  // ⭐ 额度只认「自动刷」在 state 里记的 picked，不数报告文件（手动刷写报告但不占额度）
  const countPickedToday = (now = new Date()) => {
    const st = readJson(dutyStateFile, {})
    return st.day === dayKey(now) ? Number(st.picked || 0) : 0
  }
  const roundsToday = (now = new Date()) => {
    const st = readJson(dutyStateFile, {})
    return st.day === dayKey(now) ? Number(st.count || 0) : 0
  }

  // ⭐ 「复核评论」：拿判重表里最近的记录，去 B站 核一遍到底公开可见没有（发出去≠可见）
  let verifying = false
  const runVerify = async (why = 'manual') => {
    if (verifying) return { ok: false, error: '上一次复核还没跑完，等它完事' }
    verifying = true
    try {
      log(`评论复核开始（${why}）`)
      const r = await verifyRecent(stateDir, { log })
      const f = appendVerifyToReport(stateDir, r.text)
      log(`评论复核结束（${why}）：查了 ${r.checked.length} 条${f ? `，已写进 ${f}` : ''}`)
      return { ok: true, why, checked: r.checked, skipped: r.skipped, text: r.text, report: f || '' }
    } catch (e) {
      log(`评论复核失败（${why}）：${e?.message ?? e}`)
      return { ok: false, why, error: String(e?.message ?? e) }
    } finally { verifying = false }
  }

  /* sessionIdOf / 会话键 / 会话有身份 现在都在模块顶层（导出了，能被 tests 直接测）。
   * ⭐ 2026-10-23：会话 id 有两种写法（`xxx` / `session-xxx`），比较一律先去掉前缀，
   *    否则会出「明明选的是这间，却说它没醒着」这种怪事（speak-up 用户报过同一个坑）。
   * ⭐ 2026-12-01：读身份一律走 sessionIdOf，**不要直接读 `agent.id`**。 */
  /* ⭐ 2026-10-23（反馈）：原来只认 `session-` 开头的目录名，
   *    于是别的插件自己建的会话（`bili-whale`、IM 桥的 `im-…`）在下拉里根本选不到。
   *    真正该排掉的只有「裸 UUID」那些（子代理 / 会话内容的中间目录）。 */

  // ⭐ 自动刷：到点不 headless，而是往「伙伴住的会话」followup 一句，让 TA 自己开一轮去刷（占每天额度）
  //   目标会话：设置里选的优先；没选就自动挑「最近聊过、非空、非归档」的那个 —— 不写死任何人的 id
  const listDirs = (p) => {
    try { return readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return [] }
  }

  const pickRecentSession = () => {
    try {
      const base = join(dirname(stateDir), 'storages')
      const sessRoot = join(dirname(stateDir), 'sessions')
      const cacheDir = join(base, 'session_projcache', 'sessions')
      // ⚠ 归档要实时：界面上一归档，就不能再被挑中。存储文件只在退出时刷，所以先问服务。
      const archived = new Set()
      try {
        const wr = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
        const ids = wr && wr.archivedSessionIds
        if (Array.isArray(ids)) for (const id of ids) archived.add(String(id))
      } catch {}
      try {
        for (const id of (readJson(join(base, 'workspace.json'), {})?.global?.archivedSessionIds || [])) archived.add(String(id))
      } catch {}
      let best = null
      // ⭐ 「未分组」那批会话直接躺在 sessions/<会话id>/ 下（没有中间那层工作区目录），
      //   以前只认 sessions/<工作区>/<会话>，所以这批永远挑不到 —— 两级都认。
      const 位置 = []
      for (const 一层 of listDirs(sessRoot)) {
        if (existsSync(join(sessRoot, 一层, 'session.v4.jsonl.zstd'))) {
          位置.push({ ws: '', sid: 一层 })
          continue
        }
        for (const sid of listDirs(join(sessRoot, 一层))) 位置.push({ ws: 一层, sid })
      }
      for (const { ws, sid } of 位置) {
        {
          // ⚠ 别拿 id 的形状当判据：插件建的会话（QQ 群那种）就是裸 uuid，
          //   按「看起来像 uuid 就跳过」会正好把「未分组」那批筛掉。
          //   有没有日志才是判据（下一条）。
          if (archived.has(sid)) continue
          if (!existsSync(join(sessRoot, ws, sid, 'session.v4.jsonl.zstd'))) continue
          let at = 0
          let blank = false
          try {
            const meta = readJson(join(cacheDir, sid + '.json'), {})?.record?.rows?.sessionListMetadata?.val || {}
            at = Number(meta.lastPromptAt || 0)
            blank = Boolean(meta.blank)
          } catch {}
          if (blank) continue
          if (!best || at > best.at) best = { id: sid, at }
        }
      }
      return best ? best.id : ''
    } catch { return '' }
  }

  // ⭐ 最后兜底：一个可用会话都没有时，新建一个（用完就收，别一直占着）
  //
  // ⚠⚠ 2026-10-24 修（用户报错）：
  //   `本轮运行失败  agent "session-…" has no provider/model: set AgentOptions.provider and
  //    AgentOptions.model or supply both via the agent/request waterfall`
  //   真因：这里新建 agent 时**没给模型**。宿主不会替它猜，于是一开跑就失败。
  //   只有「设置里没选目标会话、又没任何聊过的会话」时才会走到这条路，所以大部分人碰不到。
  //   → 现在按三级取模型：① 设置里的子代理模型 ② 当前/最近会话正在用的模型 ③ 都没有就**不建**，
  //     并写清楚该去哪儿设，别丢给用户一句看不懂的英文。
  const 取兜底模型 = () => {
    const p = String(cfg.subProvider || '').trim()
    const m = String(cfg.subModel || '').trim()
    if (p && m) return { provider: p, model: m }
    try {
      const 参照 =
        (typeof ctx.agents?.currentInitiator === 'function' ? ctx.agents.currentInitiator() : null) ||
        ((typeof ctx.agents?.list === 'function' ? ctx.agents.list() : []) || [])[0]
      const c = 参照?.session?.requestHeader?.()?.config
      if (c && c.provider && c.model) return { provider: c.provider, model: c.model }
    } catch { /* 拿不到就算了 */ }
    return null
  }

  const createScanSession = async () => {
    if (typeof ctx.agents?.create !== 'function') return { id: '', agent: null }
    try {
      const 模型 = 取兜底模型()
      if (!模型) {
        log('自动刷：没有可用会话，想临时建一个，但**不知道该用哪个模型**（设置里的子代理模型是空的，也没有活着的会话可参照）')
        log('   → 去设置 → 刷B站：「自动刷在哪个会话」挑一个，或者在「派子代理刷的模型」里选一个')
        return { id: '', agent: null }
      }
      const sid = 'session-' + randomUUID()
      const handle = await ctx.agents.create({
        sessionId: sid,
        meta: { cwd: stateDir },
        agentOptions: { provider: 模型.provider, model: 模型.model },
      })
      const agent = handle?.agent || null
      let done = false
      const dispose = () => {
        if (done) return
        done = true
        try { handle?.dispose?.() } catch {}
      }
      // 这一轮结束后再收（留 30 秒给收尾），另外兜一个 20 分钟上限
      try { agent?.ctx?.on?.('agent/turn-stopping', () => setTimeout(dispose, 30_000)) } catch {}
      setTimeout(dispose, 20 * 60_000)
      log('自动刷：没有可用会话，临时新建了一个（' + sid.slice(0, 20) + '…）')
      return { id: sid, agent }
    } catch (e) {
      log('自动刷：新建会话失败（' + (e?.message ?? e) + '）')
      return { id: '', agent: null }
    }
  }

  // ── 收到的 @ / 回复 ─────────────────────────────────────────────────
  //  ⭐ 设计：**宿主只负责「让她知道有人找」，回不回、怎么回是她自己的事。**
  //     不派子代理代回（那会变人机味）；不强制、不评分、不替她措辞。
  const inboxFile = join(stateDir, 'inbox.json')

  // ⭐ 返回 null = **不过滤**（谁都理）；返回 Set = 只理名单里这些人。
  //    ⚠️ 一开始是"留空就只理 dmUid"，可「别人回了我的评论」这条路的发送者**永远是别人**，
  //       拿自己的 UID 当白名单等于把整个功能锁死（2026-10-21 踩到）。
  const inboxTargets = () => {
    const set = new Set()
    for (const x of String(cfg.inboxUids || '').split(/[,，\s]+/)) {
      if (/^\d+$/.test(x)) set.add(x)
    }
    return set.size ? set : null
  }

  const 收件键 = (it) => String(it.kind || 'x') + ':' + String(it.rpid || it.id || '')

  /** 只拉「@ / 回复」那两路（随叫随到也用这一份，别抄第二套） */
  async function pullAtReplies(options = {}) {
    return readAtReplies(call, { ...options, log })
  }

  async function pullInbox() {
    const items = await pullAtReplies()
    // ⭐ 第三路：私信（2026-10-22）—— 她 @ 完还能直接把视频转发给「我」，
    //    只认名单里那几个人发的（默认就是「私信 UID」那个号＝她本人）；别人发的记一条日志、不理。
    //    ⚠️ 一次分享多条要**全抽**，不能只取最近一条。
    try {
      const 名单 = []
      const 我 = Number(cfg.dmUid || 0)
      if (我 > 0) 名单.push(我)
      for (const x of String(cfg.inboxUids || '').split(/[,，\s]+/)) {
        if (/^\d+$/.test(x)) 名单.push(Number(x))
      }
      let 陌生人 = 0
      for (const uid of [...new Set(名单)]) {
        try {
          // ⚠️ 2026-10-24 修：以前只看最近 20 条 —— 自己回得多的时候，最近 20 条**全是自己发的**，
          //    对方那条转发被挤出窗口 ⇒ 收件箱永远是空的（她点「看一眼」看着就是「没用」）。
          //    现在往前翻 3 页；并且**自己发的**不算「陌生人」（那是噪音，不是别人乱发）。
          const raw = await call('bili_dm_recent', { size: 30, talker_id: uid, pages: 3 })
          const j = typeof raw === 'string' ? JSON.parse(raw) : raw
          const 我自己 = Number((j && j.me) || 0)
          for (const m of (j && j.items) || []) {
            if (Number(m.from_uid) !== uid) {
              if (Number(m.from_uid) !== 我自己) 陌生人++     // 别人发的一律不理
              continue
            }
            // ⚠️ 2026-10-24 修：以前 `if (!bv) continue` —— **只认带视频的私信**，
            //    她单纯给 B站 那边发一句话（没有视频）就被静默丢掉，那边当然永远不回。
            //    现在纯文字私信也递；没视频就是「只说了一句话」，回法自然也不同（见 renderInbox / 触发语）。
            const bv = String(m.bv || '')
            const 话 = String(m.text || '').trim()
            if (!bv && !话) continue
            items.push({
              kind: 'dm', id: String(m.key || bv || m.ts), mid: uid,
              nickname: '你私信转发的', bvid: bv,
              content: 话.slice(0, 120),
              rpid: 0, root: 0, at: Number(m.ts) || 0,
            })
          }
        } catch (e) { log('收件箱：私信（' + uid + '）读失败 ' + (e?.message ?? e)) }
      }
      if (陌生人) log('收件箱：私信里有 ' + 陌生人 + ' 条不是名单里的人发的，没理')
    } catch (e) { log('收件箱：私信那一路出错 ' + (e?.message ?? e)) }
    return items
  }

  /** 今天已经回过「别人」几条（自己 @ 自己的不算额度） */
  function 今天回过别人几条() {
    try {
      const box = readJson(inboxFile, { seen: {} })
      const today = dayKey(new Date())
      const 自己 = Number(cfg.dmUid || 0)
      let n = 0
      for (const rec of Object.values(box.seen || {})) {
        if (!rec || !rec.replied || !rec.repliedAt) continue
        if (dayKey(new Date(Number(rec.repliedAt))) !== today) continue
        const mid = Number(rec.mid || 0)
        if (mid && mid === 自己) continue
        n++
      }
      return n
    } catch (e) { return 0 }
  }

  /**
   * 拉一遍，挑出「该让她知道的」。**只挑不记账** —— 真递出去了才记（见 commitInbox）
   * ⭐ 2026-10-24（她说的「点了没东西也要说一句，不然像按钮坏了」）：
   *    顺手把「为什么没挑出来」也数出来。只回一句「没有」，她自己分不清是 B站 真没有、
   *    还是被「同一条只提醒一次 / 每天额度」挡住了 —— 那种时候越看越像坏了。
   */
  async function pickInbox(选项 = {}) {
    // ⭐ 2026-10-25（她定的）：手动点「看一眼」= 她亲自要的 —— 不被「同一条只提醒一次」、
    //    「提醒次数到顶」、「每天最多回别人几条」这三道闸挡住；「回过了」「不在名单里」照旧跳过。
    const 手动 = Boolean(选项 && 选项.手动)
    const 统计 = { 拉到: 0, 回过: 0, 提过: 0, 次数到: 0, 额度挡: 0, 名单外: 0 }
    if (!cfg.inboxOn) return { items: [], 统计, 关了: true }
    const who = inboxTargets()   // null = 谁都理
    const box = readJson(inboxFile, { seen: {} })
    if (!box.seen || typeof box.seen !== 'object') box.seen = {}
    const out = []
    // ⭐ 一天最多回「别人」几条：自己 @ 自己的不算额度（那是必须回的）
    const 自己号 = Number(cfg.dmUid || 0)
    const 每天上限 = Math.max(0, Number(cfg.inboxPerDay ?? 5))
    let 别人余 = Math.max(0, 每天上限 - 今天回过别人几条())
    const 卡了 = []
    for (const it of await pullInbox()) {
      统计.拉到++
      if (who && !who.has(String(it.mid || ''))) { 统计.名单外++; continue }   // 填了名单 = 只理这些人；留空 = 谁都理
      const k = 收件键(it)
      const rec = box.seen[k] || { n: 0, replied: false }
      if (rec.replied) { 统计.回过++; continue }                            // 回过了就不再提
      if (!手动 && cfg.inboxOnceOnly && rec.n >= 1) { 统计.提过++; continue }   // 「同一条只提醒一次」
      if (!手动 && rec.n >= Math.max(1, Number(cfg.inboxMaxRemind || 2))) { 统计.次数到++; continue }
      const 是别人 = Number(it.mid || 0) !== 自己号
      if (是别人 && !手动) {
        if (别人余 <= 0) { 卡了.push(it); 统计.额度挡++; continue }            // 额度用完，这次不递
        别人余--
      }
      out.push(it)
    }
    if (卡了.length) {
      log('收件箱：今天回别人的额度用完了（' + 今天回过别人几条() + '/' + 每天上限 + '），'
        + 卡了.length + ' 条别人的先不递了')
    }
    return { items: out, 统计 }
  }

  /** 真的递出去了才记账 —— 没递成功就不算提醒过，下次还会提 */
  function commitInbox(items) {
    try {
      const box = readJson(inboxFile, { seen: {} })
      if (!box.seen || typeof box.seen !== 'object') box.seen = {}
      for (const it of items) {
        const k = 收件键(it)
        const rec = box.seen[k] || { n: 0, replied: false }
        rec.n = Number(rec.n || 0) + 1
        rec.lastAt = Date.now()
        rec.mid = Number(it.mid || 0)      // 谁的 —— 日额度只算「别人」
        rec.kind = String(it.kind || '')
        box.seen[k] = rec
      }
      // ⭐ 顺手剪枝：只留最近的 300 条。不然 seen 只增不减，一年后是个几万条的 JSON
      const 条目 = Object.entries(box.seen)
      if (条目.length > 300) {
        const 留 = 条目
          .sort((a, b) => Number((b[1] && b[1].lastAt) || 0) - Number((a[1] && a[1].lastAt) || 0))
          .slice(0, 300)
        box.seen = Object.fromEntries(留)
      }
      writeJson(inboxFile, box)
    } catch (e) { log('收件箱记账失败：' + (e?.message ?? e)) }
  }

  /** 她用 bili_reply 回完之后，把那个视频下待处理的都标成已回 */
  function markInboxReplied(bvid, rpid) {
    try {
      const box = readJson(inboxFile, { seen: {} })
      if (!box.seen) return
      let changed = false
      for (const k of Object.keys(box.seen)) {
        const rec = box.seen[k]
        // 同一条评论的精确匹配；没有 rpid 就按「这个视频处理过」整体放过
        if (rpid && k.endsWith(':' + String(rpid))) {
          rec.replied = true
          rec.repliedAt = Date.now()
          changed = true
        }
      }
      if (changed) writeJson(inboxFile, box)
    } catch (e) { log('收件箱记账失败：' + (e?.message ?? e)) }
  }

  /**
   * ⭐ 2026-10-22「门对门」：记住「这条 BV 是私信转进来的」，6 小时内有效。
   *    bili_scan 定点看这一条时据此关掉评论块 —— 私信进来的就只私信回。
   *    单独一个文件，别跟 inbox.json 的记账混在一起（那边是"递没递过"，这边是"哪条从哪来"）。
   */
  const dmShareFile = join(stateDir, 'dm-share.json')
  const DM_SHARE_TTL = 6 * 3600_000
  function markDmShares(items) {
    try {
      const list = (items || []).filter((it) => it && it.kind === 'dm' && it.bvid)
      if (!list.length) return
      const now = Date.now()
      const out = {}
      for (const [k, v] of Object.entries(readJson(dmShareFile, {}) || {})) {
        if (Number(v) && now - Number(v) < DM_SHARE_TTL) out[k] = Number(v)
      }
      for (const it of list) out[String(it.bvid)] = now
      writeJson(dmShareFile, out)
      log('收件箱：记下 ' + list.length + ' 条「私信转来的」，这几条这轮不发公开评论')
    } catch (e) { log('记私信来源失败（不影响）：' + (e?.message ?? e)) }
  }
  function isDmShare(bvid) {
    try {
      const t = Number((readJson(dmShareFile, {}) || {})[String(bvid || '')] || 0)
      return t > 0 && Date.now() - t < DM_SHARE_TTL
    } catch { return false }
  }

  /** 拼成一段人话（不是指令）—— 里面带 rpid / root，她用 bili_reply 回的时候要用 */
  function renderInbox(items) {
    const 自己 = Number(cfg.dmUid || 0)
    const 行 = (it) => {
      const 谁 = it.nickname || ('UID ' + it.mid)
      const 是私信 = it.kind === 'dm'
      if (是私信) {
        const 话0 = String(it.content || '').replace(/\s+/g, ' ').slice(0, 120)
        // 私信那条只说「你把这条转给我了」—— 不套「在…下面 …了你」，也不显示 rpid（私信没有）
        if (!it.bvid) {
          // ⭐ 纯文字私信（没带视频）：就一句话，照样要回，而且不用去评论区
          return '· ' + ownerName + ' 私信跟你说了一句：「' + 话0 + '」'
        }
        return '· 你私信转给我一条视频：「' + 话0 + '」' + String.fromCharCode(10) + '  ' + it.bvid
      }
      const 哪 = it.title ? '《' + it.title + '》下面' : '一个视频下面'
      const 啥 = it.kind === 'reply' ? '回了你的评论' : '@ 了你'
      const 话 = String(it.content || '').replace(/\s+/g, ' ').slice(0, 120)
      // ⚠️ 两个踩过的坑：bvid 自己就带「BV」前缀（原来写成「BV BV1xx」）；
      //    中文直接拼接会出现「下面@ 了你」（原来漏了空格）
      return '· ' + 谁 + ' 在' + 哪 + ' ' + 啥 + '：「' + 话 + '」\n  ' + it.bvid
        + '　rpid=' + (it.rpid || 0) + (it.root ? '　root=' + it.root : '')
    }
    // ⭐ 2026-10-22「门对门」：分三组，**每组各写各的回法** ——
    //    私信进来的私信回、评论区 @ 的在评论区回，不许串。
    //    （原来只有一句统一的"正文里不要手打@"，那是评论区的语法，
    //     私信那条吃到它就等于被叫去评论区回 —— 2026-10-22 主人指出）
    const ownerName = String(cfg.ownerName || '你')
    const 私信们 = items.filter((it) => it.kind === 'dm')
    const 我的 = items.filter((it) => it.kind !== 'dm' && Number(it.mid || 0) === 自己)
    const 别人 = items.filter((it) => it.kind !== 'dm' && Number(it.mid || 0) !== 自己)
    const 段 = []
    if (私信们.length) {
      const 有视频 = 私信们.some((it) => it.bvid)
      段.push((有视频
        ? '〔' + ownerName + ' 私信转给你 ' + 私信们.length + ' 条视频 —— 看完**私信回**〕'
        : '〔' + ownerName + ' 在 B站 私信里跟你说话 —— **私信回**〕')
        + String.fromCharCode(10) + 私信们.map(行).join(String.fromCharCode(10))
        + String.fromCharCode(10) + '  ↳ 回法：用 `bili_send_message` 私信回对方，**不发评论、不 @**；'
        + '话里**不用带 BV 号**（对方转给你的，对方知道是哪条）。')
    }
    if (我的.length) {
      段.push('〔' + ownerName + ' 在评论区找你了 —— 在**评论区**回〕'
        + String.fromCharCode(10) + 我的.map(行).join(String.fromCharCode(10))
        + String.fromCharCode(10) + '  ↳ 回法：用 `bili_reply` 在评论区回（楼中楼带 root）；'
        + '正文里**不要**手打 @，B站会自己加「回复 @某某」。**不用再私信说一遍**。')
    }
    if (别人.length) {
      段.push('〔别人回了你的评论 —— 想回就回，也是在评论区回〕'
        + String.fromCharCode(10) + 别人.map(行).join(String.fromCharCode(10))
        + String.fromCharCode(10) + '  ↳ 回法同上一类：评论区回，正文别手打 @。')
    }
    return 段.join(String.fromCharCode(10) + String.fromCharCode(10))
  }

  /** 找「伙伴住的那个会话」并拿到 agent —— 自动刷、随叫随到共用这一份。
   *  找不到就返回 null，原因已经写进日志（不留一句看不懂的英文给使用者）。 */
  const 取目标会话 = async (谁 = '自动刷', 指定 = '', { 允许临时 = false } = {}) => {
    let target = String(指定 || cfg.targetSession || '').trim()
    if (!target) target = pickRecentSession()          // 没选 → 最近聊过的那个
    let agent = null
    if (!target) {
      const made = await createScanSession()           // 实在没有 → 临时新建
      target = made.id
      agent = made.agent
    }
    if (!target) { log(谁 + '：找不到可用的目标会话（请在设置里选一个会话）'); return null }
    if (!agent) {
      try { agent = ctx.agents?.get?.(target) } catch {}
    }
    if (!agent) agent = (ctx.agents?.list?.() || []).find((a) => 会话键(sessionIdOf(a.session)) === 会话键(target))
    /* ⭐ 1.0.6：这里原来直接 return null —— 于是「DSH 开着、但伙伴住的那个会话没被加载」
     *    时，自动刷每到点撞一次墙、整轮作废、额度退回，日志里只剩「目标会话现在没醒着」。
     *    ⚠ 只有**自动刷**允许临时开一间（`允许临时`）：它的产物是 out/ 里的报告文件，不需要人在场；
     *      提醒、到点发动态都**不**走这条 —— 提醒开一间临时会话没人应答，白开；
     *      到点发动态更不该让一间没上下文的会话替她对外发言。
     *    （PR #9 原本对这三个调用方一律生效，这里收窄成只给自动刷用。） */
    if (!agent && 允许临时) {
      const made = await createScanSession()
      if (made?.agent) {
        log(谁 + '：目标会话没醒着，这一轮改用临时会话（' + String(made.id).slice(0, 20) + '…）')
        agent = made.agent
        target = made.id
      }
    }
    if (!agent) { log(谁 + '：目标会话现在没醒着（' + target.slice(0, 20) + '…）—— 先去那儿说句话再等下一轮'); return null }
    if (typeof agent.followup !== 'function') { log(谁 + '：agent 没有 followup'); return null }
    return { target, agent }
  }

  // ⭐ 到点自动发动态（2026-10-26，主人要的）：**不绑当前对话** —— 到点插件把一句话派给
  //    设置里选的那个会话（留空 = 跟自动刷同一个），那边的伙伴自己读报告、写动态、回评论。
  //    三条约束：① 每天只派一次（state.json 的 dynTickDay 记账）② 错过超过 3 小时就不补
  //    （免得半夜或第二天早上突然发）③ 跟刷站那套完全独立，不看谷时、不看 autoMode。
  const 动态时间窗 = (now) => {
    const t = String(cfg.dynamicTime || '').trim()
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(t)
    if (!m) return false
    const target = new Date(now)
    target.setHours(Number(m[1]), Number(m[2]), 0, 0)
    const diff = now.getTime() - target.getTime()
    return diff >= 0 && diff <= 3 * 60 * 60 * 1000
  }

  const triggerDynamicPost = async (why = 'auto') => {
    const 递 = await 取目标会话('到点发动态', String(cfg.dynamicSession || '').trim())
    if (!递) return false
    const { target, agent } = 递
    const ownerN = String(cfg.ownerName || '你')
    const 文案 = (String(cfg.dynamicPrompt || '').trim() || DYNAMIC_TMPL)
      .split('{owner}').join(ownerN)
      .split('{home}').join(stateDir)
    const msg = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: 文案 }],
      source: { kind: 'bili-duty-dynamic' },
    }
    try {
      await agent.followup(msg)
      log('到点发动态：已派给会话 ' + target.slice(0, 20) + '…（' + why + '）')
      return true
    } catch (e) {
      log('到点发动态：派活失败 ' + (e?.message ?? e))
      return false
    }
  }

  // 定时器每跳都会调它：先记账再派，派不出去就把记账退回，下一分钟还能重试
  let 动态派活中 = false
  const 动态那一跳 = async () => {
    if (动态派活中) return
    if (!cfg.dynamicAutoOn || !cfg.dynamicOn) return
    const now = new Date()
    const today = dayKey(now)
    const st = readJson(dutyStateFile, {})
    if (st.dynTickDay === today) return
    if (!动态时间窗(now)) return
    动态派活中 = true
    try {
      writeJson(dutyStateFile, { ...st, dynTickDay: today })
      const ok = await triggerDynamicPost('auto')
      if (!ok) {
        const cur = readJson(dutyStateFile, {})
        if (cur.dynTickDay === today) {
          delete cur.dynTickDay
          writeJson(dutyStateFile, cur)
        }
      }
    } finally {
      动态派活中 = false
    }
  }

  const triggerFeiyuScan = async (why, extra, box) => {
    const 递 = await 取目标会话('自动刷', '', { 允许临时: true })
    if (!递) return false
    const { target, agent } = 递
    const msg = {
      id: randomUUID(),
      role: 'user',
      // ⭐ 这段是设置页「自动刷触发语」，可改；留空回落到内置默认
      content: [{ type: 'text', text: (() => {
        const ownerN = String(cfg.ownerName || '你')
        const t = String(cfg.triggerPrompt || '').trim() || TRIGGER_TMPL
        const base = t.split('{owner}').join(ownerN)
        // ⭐ 2026-10-22「门对门」：这一轮如果只有私信，就别叫她去刷一整轮、也别叫她去评论 ——
        //    原来的触发语里有「该发评论发评论」，对私信那条是错的。
        const 全私信 = Array.isArray(box) && box.length > 0 && box.every((it) => it && it.kind === 'dm')
        const 有视频 = Array.isArray(box) && box.some((it) => it && it.kind === 'dm' && it.bvid)
        const 例外 = 全私信
          ? (有视频
            ? '⚠️ 这一轮只有' + ownerN + '私信转来的一条视频：**只看那一条**（`bili_scan` 传 bvid），别刷整轮；'
              + '看完**私信回对方**，不要发评论、不要 @、也不要去评论区。' + String.fromCharCode(10) + String.fromCharCode(10)
            : '⚠️ 这一轮只是' + ownerN + '在 **B站 私信**里跟你说了一句话（没带视频）：'
              + '**不用刷、不用看视频、也不用去评论区**；看完**用 `bili_send_message` 私信回**对方，'
              + '话里不用带 BV 号。' + String.fromCharCode(10) + String.fromCharCode(10))
          : ''
        // ⭐ 有 @ / 回复就一起递过去：一条消息里说完，别连着弹两下
        return 例外 + (extra ? base + String.fromCharCode(10) + String.fromCharCode(10) + extra : base)
      })() }],
      source: { kind: 'bili-duty-scan' },
    }
    try {
      await agent.followup(msg)
      // ⭐ 递出去了才记「这条是从私信来的」—— 没递进去就别乱关评论块
      if (Array.isArray(box) && box.some((it) => it && it.kind === 'dm')) markDmShares(box)
      log('自动刷：已触发伙伴自己刷一轮（' + why + '，会话 ' + target.slice(0, 20) + '…）')
      return true
    } catch (e) {
      log('自动刷：触发失败 ' + (e?.message ?? e))
      return false
    }
  }

  // ⭐ 自动刷时段：三档（0.7.1 起）—— manual 只手动 / valley 只在谷时 / always 全天都跑
  //    老开关 peakValley 还认（开 = valley，关 = manual），见 迁移老配置
  const 自动模式 = () => {
    const m = String(cfg.autoMode || '')
    if (m === 'manual' || m === 'valley' || m === 'always') return m
    return cfg.peakValley ? 'valley' : 'manual'
  }


  /**
   * ⭐ 0.10.0（2026-11-18）：**静默时段**。
   *
   * 用户的原话：想在 23:00 到第二天 12:00 之间一句都别刷 —— 那段时间推给它的推荐没人看，
   * 可轮次照样被用掉，第二天醒来额度已经空了。
   *
   * ⚠ 它跟「谷时窗口」不是一回事，别混：
   *   谷时是**官方定价区间**（工作日 9–12、14–18 之外全是谷时），那是价格，不是我们的喜好，
   *   所以那两个窗口的时间**不给改**；而静默是「谷时里我也不想让它跑的那一段」，
   *   只会把能跑的时段**再缩小**，绝不会把高峰说成谷时。
   *
   * ⚠ 必须支持跨零点：23:00 → 12:00 这种写法最常见。
   */
  const 在静默里 = (now) => 在静默时段(now, { on: cfg.quietOn, from: cfg.quietFrom, to: cfg.quietTo })

  // ⭐ 谷时定时器：每 60 秒看一次，满足四件事才跑
  //    ① 自动刷不是「只手动」 ② 今天自动刷的轮数没到上限 ③ 现在落在某个谷时窗口里（全天模式不看这条）
  //    ④ 离上一轮已经隔够「两轮之间至少隔几分钟」
  //    ★ 2026-10-19 改：原来「每个窗口每天只跑一次」（windows[key] 打勾）⇒ 一天最多 3 轮，
  //      perDay 填 5 永远用不满。现在改成**窗口内按间隔轮转**，直到额度用完。
  //    ★ 2026-10-22 改：判时段不看星期的问题修了（周末整天算谷时，用 inValley）；
  //      间隔从「小时」改成「分钟」，想跑密的人能调到 5 分钟一轮。
  const tick = () => {
    try {
      refreshCfg()                    // ⭐ 定时器活得比设置页久：每一跳都重新读一遍配置
      // ⭐ 到点发动态跟刷站那条路完全独立（不看谷时、不看 autoMode），所以放在下面「只手动」早退之前
      Promise.resolve(动态那一跳()).catch((e) => log('到点发动态那一跳出错（已兜住）：' + (e?.message ?? e)))
      const 模式 = 自动模式()
      if (模式 === 'manual') return
      const now = new Date()
      // ⭐ 静默时段：这一段里一律不跑，**也不吃轮次**（额度一点不扣）
      if (在静默里(now)) return
      const st = readJson(dutyStateFile, {})
      // ⭐ 0.9.1：上一轮**没投出去**（目标会话没醒着之类）时给个冷却 ——
      //   以前失败会把 lastRunAt 退回去，于是下一分钟又撞一次，日志一分钟一条刷十几分钟。
      if (Number(st.retryAfter || 0) > now.getTime()) return
      const today = dayKey(now)
      const used = countPickedToday(now)
      if (used >= Number(cfg.perDay || 0)) return
      // ⭐ 两轮之间至少隔这么久（手动跑不受这个限制）
      const gapMs = Math.max(5, Number(cfg.gapMin) || 180) * 60_000
      const lastAt = Date.parse(String(st.lastRunAt || '')) || 0
      if (lastAt && now.getTime() - lastAt < gapMs) return
      // 全天模式 = 一个「永远开着」的窗口；谷时模式 = 勾了的那几个窗口
      const 候选 = 模式 === 'always'
        ? [{ k: 'always', w: null }]
        : ['noon', 'night'].filter((k) => cfg[k]).map((k) => ({ k, w: WINDOWS[k] }))
      for (const { k, w } of 候选) {
        if (w && !inValley(now, w)) continue
        const key = `${today}:${k}`
        const rounds = used + 1
        // ⚠ 退回补丁**只用今天的账**（跨天第一轮失败时，st 里还挂着昨天的数）
        const before = 退额补丁(st, { today, used })
        // ⚠ windows 是「今天这个窗口跑过了」的标记：跨天时别把昨天的键再并进来
        //   （bumpState 会清零，这里再 spread 一遍就等于又塞回去了 —— state.json 里越堆越多）
        bumpState({ windows: { ...(st.day === today ? (st.windows || {}) : {}), [key]: true }, count: rounds, picked: rounds, lastRunAt: now.toISOString(), lastWhy: k, retryAfter: 0 })
        Promise.resolve((async () => {
          let extra = ''
          let box = []
          try {
            const 收件 = await pickInbox()
            box = 收件.items
            if (box.length) {
              extra = renderInbox(box)
              log('收件箱：这一轮递过去 ' + box.length + ' 条（@ / 回复）')
            }
          } catch (e) { log('收件箱：这一轮拉取失败 ' + (e?.message ?? e)) }
          let sent = false
          try {
            sent = await triggerFeiyuScan(`window:${k}`, extra, box)
            if (sent && box.length) commitInbox(box)   // 真递出去了才记账
          } catch (e) { log('收件箱：投递异常 ' + (e?.message ?? e)) }
          return sent
        })())
          .then((ok) => {
            // ⭐ 没投出去（目标会话没醒着之类）⇒ 把额度和间隔都退回去，下个周期还能重试
            if (ok === false) {
              // ⭐ 0.9.1：额度和间隔都退回，但**加 10 分钟冷却** —— 不然会话一直没醒着就每分钟撞一次
              bumpState({ ...before, retryAfter: Date.now() + 10 * 60_000 })
              log('自动刷：这一轮没投出去，额度已退回，10 分钟后再说（多半是目标会话没开着：去那儿说句话它就醒了）')
            }
          })
          .catch((e) => { log('自动刷：投递异常（已兜住）' + (e?.message ?? e)) })
        return
      }
    } catch (e) {
      log(`定时器这一跳出错（已兜住，不影响宿主）：${e?.stack ?? e}`)
    }
  }

  try {
    const timer = setInterval(tick, 60_000)
    timer.unref?.()                                    // 别因为这个定时器让进程不肯退出
    ctx.effect(() => () => clearInterval(timer), 'bili-duty: 谷时定时器')
  } catch (e) { log(`定时器没起来：${e?.message ?? e}`) }

  // ── 随叫随到：有人找我就马上告诉你 ─────────────────────────────────
  //  ⭐ 2026-10-24：刷一轮要等谷时，中间有人 @ 你、私信你，本来得等到下一轮才知道。
  //     现在隔一会儿问一句，有新东西立刻递到伙伴手上 —— 不用等下一轮。
  //  ⚠️ B站 没有推送接口（没有 webhook、没有回调地址），所谓「立马」只能是**定时去问**：
  //     所以先问一个最小的「未读数」（一个请求、几百字节），数字变了才去读具体是谁说了什么。
  //     不能每跳都把私信列表全拉一遍 —— 那既不省流量，也更容易被风控。
  //  ⚠️ 这只是**通知**，不是代回：回不回、怎么回、要不要看视频，都是她自己的事。
  const watchFile = join(stateDir, 'watch.json')

  const 提醒间隔毫秒 = () => 钳提醒间隔(cfg.watchInterval) * 1000
  const 现在是谷时 = (now) => inValley(now, WINDOWS.noon) || inWindow(now, WINDOWS.night)

  /**
   * ⭐ 0.9.4（用户报的）：读私信会话列表。
   *
   * ⚠ 为什么要单独抽出来：`bili_unread_messages`（消息中心的未读汇总）**不可信** ——
   *   实测有的号那个接口里的 `chat` **永远是 0**，哪怕私信列表里明明有未读。
   *   而 `bili_dm_sessions` 返回的每个会话自带 `unread`，那个是准的。
   *   以前门槛只看汇总的 chat，于是「私信一直读不到、定时器一次都不跑」。
   */
  async function 读私信会话() {
    const raw = await call('bili_dm_sessions', { size: 10 }, { timeoutMs: 40_000 })
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!j || j.ok === false || j.error) {
      log('提醒：私信会话列表读不到 ' + (j?.error ?? ''))
      return { 会话们: [], 有新: [] }
    }
    const 会话们 = Array.isArray(j.items) ? j.items : []
    const 有新 = 会话们.filter((x) => Number(x.unread) > 0).slice(0, 3)
    return { 会话们, 有新 }
  }

  /** 私信那一路：先看谁有未读，再只读那几个人的最近几条 */
  async function 收私信(feed, 会话们) {
    const box = readJson(watchFile, { seen: {} })
    if (!box.seen || typeof box.seen !== 'object') box.seen = {}
    // ⭐ 0.9.4：门槛那边已经读过会话列表了（为了不看汇总那个假 0），这里直接复用，别读两遍
    let 列表 = Array.isArray(会话们) ? 会话们 : null
    if (!列表) {
      const 读 = await 读私信会话()
      列表 = 读.会话们
    }
    const 有新 = 列表.filter((x) => Number(x.unread) > 0).slice(0, 3)
    for (const s of 有新) {
      let msgs = []
      try {
        const r2 = await call('bili_dm_recent', { size: 10, talker_id: Number(s.talker_uid) }, { timeoutMs: 40_000 })
        const j2 = typeof r2 === 'string' ? JSON.parse(r2) : r2
        if (!j2 || j2.error || j2.ok === false) throw new Error(j2?.error || '私信内容读不到')
        msgs = (j2 && j2.items) || []
      } catch (e) {
        // 一个人读不到，别把整条私信路（更别把 @ 那一路）带塌
        log('提醒：读私信内容失败（' + (s.nick || s.talker_uid) + '）' + (e?.message ?? e))
        continue
      }
      for (const m of msgs) {
        if (Number(m.from_uid) !== Number(s.talker_uid)) continue     // 只理别人发过来的
        const k = 'dm:' + String(m.key || m.ts)
        if (box.seen[k]) continue
        feed.push({
          键: k,
          谁: String(s.nick || '') || ('UID ' + s.talker_uid),
          内容: 剪短发(m.text),
          bv: String(m.bv || ''),
          ts: Number(m.ts) || 0,
        })
      }
    }
  }

  /** @ / 回复那一路：跟「每轮顺手看一眼」共用一份账（inbox.json），所以不会两边重复提 */
  async function 收提醒(feed, { 最早 = 0 } = {}) {
    const box = readJson(inboxFile, { seen: {} })
    if (!box.seen || typeof box.seen !== 'object') box.seen = {}
    for (const it of await pullAtReplies({ strict: true })) {
      // ⭐ 1.0.5：全扫那一趟会看到「从没提过」的老通知（可能是几周前的）。
      //   提醒是当场的事，把陈年老账翻出来通知一遍没意义 —— 全扫只捞最近的（默认 72 小时）。
      if (最早 && Number(it.at || 0) && Number(it.at || 0) < 最早) continue
      const k = 收件键(it)
      const rec = box.seen[k]
      if (rec && Number(rec.n || 0) >= 1) continue    // 提过就不再提（这条只报一次，不像"没回再提"）
      feed.push({
        键: '',
        谁: String(it.nickname || '有人'),
        内容: 剪短发(it.content),
        bv: String(it.bvid || ''),
        ts: Number(it.at) || 0,
        种类: String(it.kind || ''),
        // ⭐ 1.0.5：动态 / 专栏 / 音频 的提醒没有 bvid，得把「哪一类、在哪一条」带出去，
        //   拼文案时才说得出「在哪」。
        业务: Number(it.business_id) || 0,
        标的: it.dynamic_id || it.subject || 0,
        // ⭐ 0.9.5：把「要回哪一条」的 id 也带上 —— 不然 agent 只能去视频下发新评论 + 手动 @，
        //   没法回在对方那条下面（楼中楼）。上游 `_norm_feed()` 早就有这两个字段了，是这里丢的。
        楼: Number(it.rpid) || 0,
        层: Number(it.root) || 0,
        原始: it,
      })
    }
  }

  async function watchOnce() {
    const 要私信 = cfg.watchDm !== false
    const 要提醒 = cfg.watchAt !== false
    if (!要私信 && !要提醒) return
    const now = new Date()
    if (String(cfg.watchScope || 'valley') === 'valley' && !现在是谷时(now)) return
    // ⭐ 0.10.0：静默时段里也闭嘴 —— 半夜被「有人 @ 你」叫醒，跟半夜被推荐吵是同一件事。
    //   有人不想连这个也停，就关掉 quietMuteWatch，让它只管自动刷。
    if (cfg.quietMuteWatch !== false && 在静默里(now)) return

    // ① 先问一句最小的：未读数（B站 一个请求给全：@ at / 收到的回复 recv_reply）
    //   ⚠ 0.9.4：**汇总里的 chat 不能当门槛** —— 有的号那个数永远是 0（用户实测），
    //     而私信列表自己的 unread 是准的。所以私信这一路改成问会话列表；
    //     @ / 回复那两项照旧（那两项是好的）。
    const 数 = await readWatchUnread(call)
    // ⭐ 1.0.5：门槛以前只认 `at` 和 `recv_reply` 两项 —— 动态那类的 @ / 回复不一定落进这两个数，
    //   于是一个请求都不发，提醒永远递不上来（用户报「动态收不到提醒」就是这个）。
    //   现在几个计数一起看，全报 0 也每 10 分钟硬扫一遍 —— 口径和理由都在 `要不要看提醒()` 里。
    const 判提醒 = 要不要看提醒(数, { 上次全扫: Number(readJson(watchFile, {}).全扫At || 0) })
    const 该全扫 = 判提醒.该全扫
    const 有动静 = 要提醒 && 判提醒.要跑
    let 私信会话 = null
    let 有私信 = false
    if (要私信) {
      let 列表 = null
      try {
        列表 = (await 读私信会话()).会话们
      } catch (e) {
        // 列表读不到 → 传 null，让 私信有新 退回看汇总（有的号汇总反而是对的）
        log('提醒：私信列表读不到（退回看汇总）' + (e?.message ?? e))
      }
      const 判 = 私信有新(数, 列表)
      私信会话 = 列表
      有私信 = 判.有私信
      // 汇总说 0、列表却说有 → 记一行，以后再有人报「一直读不到」能一眼看出来
      if (判.来源 === '列表' && 判.有新.length && Number(数.chat || 0) <= 0) {
        log('提醒：消息中心的未读说没有私信（chat=0），但私信列表里有 ' + 判.有新.length + ' 个会话有未读 —— 按列表走')
      }
    }
    if (!有私信 && !有动静) return          // ⭐ 什么都没发生，就一两个请求

    // ② 有新东西才去读具体内容
    const 私信 = []
    const 提醒 = []
    if (有私信) {
      // 两条路各自兜住：一个人读不到，不该让 @ 那一路整跳不跑
      try { await 收私信(私信, 私信会话) } catch (e) { log('提醒：私信那一路出错 ' + (e?.message ?? e)) }
    }
    if (有动静) {
      // 全扫这一趟，不管读没读到东西都记一笔时间 —— 不然工具一直报错时，每 15 秒就重扫一遍
      if (该全扫) {
        try { writeJson(watchFile, { ...readJson(watchFile, { seen: {} }), 全扫At: Date.now() }) }
        catch (e) { log('提醒：全扫时间没记上 ' + (e?.message ?? e)) }
      }
      try {
        // 全扫只捞最近三天的（`at` 是秒），别把几周前没提过的老通知一次性翻出来
        await 收提醒(提醒, { 最早: 该全扫 ? Math.floor((Date.now() - 72 * 3600 * 1000) / 1000) : 0 })
      } catch (e) { log('提醒：@ 那一路出错 ' + (e?.message ?? e)) }
    }
    await deliverWatchBatch({
      privateMessages: 私信,
      mentions: 提醒,
      deliver: async (batch) => {
        const 递 = await 取目标会话('提醒')
        if (!递) return false
        await 递.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: 拼提醒文案(batch) }],
          source: { kind: 'bili-watch' },
        })
        return true
      },
      acknowledge: (sentPrivate, sentMentions) => {
        // 只确认实际递出的批次；超出六条的消息留待下一轮。
        if (sentPrivate.length) {
          const box = readJson(watchFile, { seen: {} })
          if (!box.seen || typeof box.seen !== 'object') box.seen = {}
          for (const x of sentPrivate) box.seen[x.键] = { ts: Date.now() }
          const 条目 = Object.entries(box.seen)
          if (条目.length > 500) {
            const 留 = 条目.sort((a, b) => Number((b[1] && b[1].ts) || 0) - Number((a[1] && a[1].ts) || 0)).slice(0, 500)
            box.seen = Object.fromEntries(留)
          }
          box.lastAt = Date.now()
          writeJson(watchFile, box)
        }
        if (sentMentions.length) commitInbox(sentMentions.map((x) => x.原始))

        log('提醒：递过去 ' + (sentPrivate.length + sentMentions.length) + ' 条')
      },
    })
  }

  const watchTick = createWatchTick({
    refresh: refreshCfg,
    enabled: () => cfg.watchOn,
    intervalMs: 提醒间隔毫秒,
    run: watchOnce,
    onError: (e) => log('提醒：这一跳出错（已兜住）' + (e?.stack ?? e)),
  })

  try {
    const wtimer = setInterval(watchTick, 15_000)
    wtimer.unref?.()
    ctx.effect(() => () => clearInterval(wtimer), 'bili-duty: 随叫随到定时器')
  } catch (e) { log(`提醒定时器没起来：${e?.message ?? e}`) }

  /* ─────────────── HTTP（设置页用） ─────────────── */

  const sendJson = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }
  const readBody = (req) => new Promise((resolve) => {
    let data = ''
    let done = false
    // ⚠️ 超过 1MB 得**先把 Promise 收掉**再掐断：只 destroy 的话它永远不 settle，
    //    这个请求就挂在那儿（不回响应、也不释放）
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    req.on('data', (c) => { data += c; if (data.length > 1_000_000) { data = ''; finish({}); req.destroy() } })
    req.on('end', () => { try { finish(JSON.parse(data || '{}')) } catch { finish({}) } })
    req.on('error', () => finish({}))
  })

  const venvPython = () => venvPythonPath(join(stateDir, '.venv'))

  /**
   * 建 venv + 装依赖 —— ⭐ **起完就返回，不等它装完**。
   *
   * 🔴 为什么必须这样（2026-10-14 事故）：第一版是 `async` 全程 await，
   *    而"建 venv + pip install"在使用者这条网络上要**几分钟** ⇒ 那个工具调用一直挂着，
   *    **整个会话僵住、连"暂停"都卡，最后只能重启 dsh** ✗。
   *    现在的做法：spawn 出去、输出追加进 `install.log`，函数立刻返回；
   *    想知道装完没 —— 读日志，或看 `bili_duty_status` 里的 `installing`。
   * 依赖走**国内镜像**（使用者那条网络 pip 直连只有 ~24KB/s ✗；uv + 清华源是几十秒 ✓）。
   */
  let installing = false
  const installLogFile = join(stateDir, 'install.log')
  const appendInstall = (s) => { try { appendFileSync(installLogFile, s, 'utf8') } catch { /* 写不进去就算了 */ } }

  const haveUv = async () => {
    const ok = await new Promise((resolve) => {
      try {
        const c = spawn('uv', ['--version'], { windowsHide: true, stdio: 'ignore' })
        c.on('exit', (code) => resolve(code === 0))
        c.on('error', () => resolve(false))
      } catch { resolve(false) }
    })
    return ok
  }

  /** 探一下某个命令在不在（用于"这台机器有没有 python"）—— 陌生人第一条坎就卡在这儿 */
  const probeCmd = (cmd) => new Promise((resolve) => {
    try {
      const c = spawn(cmd, ['--version'], { windowsHide: true, stdio: 'ignore' })
      c.on('exit', (code) => resolve(code === 0))
      c.on('error', () => resolve(false))
    } catch { resolve(false) }
  })

  const spawnLogged = (cmd, args, 超时秒 = 0) => new Promise((resolve) => {
    appendInstall(`\n$ ${cmd} ${args.join(' ')}\n`)
    let c
    try { c = spawn(cmd, args, { cwd: stateDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: pyEnv() }) }
    catch (e) { appendInstall(`起不来：${e?.message ?? e}\n`); return resolve(1) }
    const w = (b) => appendInstall(String(b))
    c.stdout?.on('data', w)
    c.stderr?.on('data', w)
    // ⭐ 1.0.0：可选超时。建 venv 时 uv 可能要联网下一份 Python，网络不通就会一直挂着；
    //   不设超时的话「装依赖」永远停在那一行，人看着像卡死（而且没有回退的机会）。
    let 定时 = null
    const 收尾 = (code) => { if (定时) clearTimeout(定时); 定时 = null; appendInstall(`\n--- exit ${code} ---\n`); resolve(code) }
    if (超时秒 > 0) {
      定时 = setTimeout(() => {
        appendInstall(`\n--- 超过 ${超时秒} 秒还没结束，掐掉 ---\n`)
        try { c.kill() } catch { /* 已经退了 */ }
      }, 超时秒 * 1000)
    }
    c.on('exit', 收尾)
    c.on('error', (e) => { appendInstall(`起不来：${e?.message ?? e}\n`); 收尾(1) })
  })

  // ⭐ 判重表也由**宿主**预先建好（两个原因）：
  //   ① 那一轮被沙箱关着，"新建文件"会被拒（2026-10-14 那条规矩）；
  //   ② 它读不出判重表 ⇒ 以为"没记录过" ⇒ 同一批视频反复推送（用户实测反馈 2026-10-16）。
  const seenFile = join(stateDir, 'seen.md')
  try {
    if (!existsSync(seenFile)) {
      writeFileSync(seenFile, [
        '# 刷B站 · 判重表（宿主预建，那一轮只往后面追加）',
        '',
        '## 评论记录（BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字）',
        '',
        '| BV | rpid | root（楼中楼才填） | 时间 | 正文前 20 字 |',
        '| --- | --- | --- | --- | --- |',
        '',
        '## 看过的视频',
        '',
      ].join('\n'), 'utf8')
    }
  } catch { /* 建不了也别拦着插件加载 */ }


  /** 找 uv：系统里的 → 插件家里下好的 → 自己下一份（给"两样都没有"的人）；主/转写两套安装共用 */
  const resolveUv = async () => {
    if (await haveUv()) return 'uv'
    // 家里已经有一份就直接用：别再喊「我先下一份」，也别每次都同步探一遍版本（10 秒超时）
    const 家里那份 = join(stateDir, 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv')
    if (existsSync(家里那份)) return 家里那份
    appendInstall('这台机器上没有 uv —— 我下一份放进插件家目录（单文件、免管理员、约 15MB，只需要一次）…\n')
    const got = await ensureUv({ dir: join(stateDir, 'bin'), log: appendInstall })
    if (got) appendInstall('uv 已就位：' + got + '\n')
    return got
  }

  /** 跟 spawnLogged 一样，但可以写进别的日志、可以带环境变量 */
  const spawnTo = (cmd, args, { sink = appendInstall, env = null } = {}) => new Promise((resolve) => {
    sink(`\n$ ${cmd} ${args.join(' ')}\n`)
    let c
    try {
      c = spawn(cmd, args, { cwd: stateDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: pyEnv(env || {}) })
    } catch (e) { sink(`起不来：${e?.message ?? e}\n`); return resolve(1) }
    const w = (b) => sink(String(b))
    c.stdout?.on('data', w)
    c.stderr?.on('data', w)
    c.on('exit', (code) => { sink(`\n--- exit ${code} ---\n`); resolve(code) })
    c.on('error', (e) => { sink(`起不来：${e?.message ?? e}\n`); resolve(1) })
  })

  /** 装主依赖：建 venv + bilibili_api 那套（搜索 / 字幕 / 评论 用得到） */
  const runInstall = () => {
    if (installing) return { ok: true, busy: true, log: installLogFile, hint: '正在装，别重复起' }
    installing = true
    appendInstall(`\n=== ${new Date().toISOString()} 开始装依赖 ===\n`)
    ;(async () => {
      try {
        const reqFile = join(pluginDir, 'vendor', 'bilibili-mcp', 'requirements.txt')
        const mirror = process.env.BILI_DUTY_PIP_MIRROR || 'https://pypi.tuna.tsinghua.edu.cn/simple'
        const venvPy = venvPython()
        const py = String(cfg.pythonPath || 'python')
          const uvCmd = await resolveUv()   // ⭐ 系统里的 → 家里下好的 → 自己下一份
        if (!existsSync(venvPy) && !uvCmd && !(await probeCmd(py))) {
          const msg = '这台机器上没有 uv，也没有可用的 python（试过 "' + py + '"），而且我自动下 uv 也没成功'
            + '（大概是网络到不了 GitHub / PyPI 镜像）。⇒ 请手动装 uv（单个 exe：https://docs.astral.sh/uv/）'
            + '或 Python 3.10+（安装时勾 Add to PATH），然后回来再点一次「装依赖」。'
          appendInstall(msg + '\n'); log(msg); installing = false; return
        }
        if (!existsSync(venvPy)) {
          // ⭐ 2026-10-17（issue #8③）：ASR 那个环境带了 --seed，主环境却漏了 ⇒ uv 建的 venv 默认不含 pip，
          //    一旦镜像失败、回退 `python -m pip` 就是 `No module named pip` ⇒ 连补救的路都没有 ✗
          //
          // ⭐ 1.0.0：**建 venv 必须点名 Python 版本**。以前不指定，uv 就拿系统里那一版；
          //   系统越新（3.15 / 3.16 …），pyyaml、cryptography 这些依赖越可能没有预编译 wheel，
          //   只能现场编译 —— 普通用户机器上没有 VS 编译工具链，就卡在编译那一步装不完。
          //   装不完 ⇒ venv 里没有 qrcode ⇒ 「扫码登录」画不出二维码（只剩一串 URL）。
          //   现在明确要 3.14（这一版各依赖都有 wheel）；本机没有时 uv 会自己下一份，
          //   下不动（网络到不了 GitHub）就退回不指定、用系统那一版，至少不比以前更糟。
          if (uvCmd) {
            const 要到了 = (await spawnLogged(
              uvCmd, ['venv', '--seed', '--python', '3.14', join(stateDir, '.venv')], 300)) === 0
            if (!要到了 && !existsSync(venvPy)) {
              appendInstall('\n（没要到 3.14 —— 退回不指定版本，就用系统那一版）\n')
              await spawnLogged(uvCmd, ['venv', '--seed', join(stateDir, '.venv')])
            }
          }
          if (!existsSync(venvPy) && !uvCmd) await spawnLogged(py, ['-m', 'venv', join(stateDir, '.venv')])
        }
        let code = 1
        // ⭐ 2026-10-17（issue #8②）：镜像也会整站拒绝（清华对部分 IP 回 403，而 pip 的报错写成"这个包不存在"，很误导）
        //    ⇒ 一个镜像失败就换下一个，别让用户在一个死镜像上反复撞
        const mirrors = [mirror, 'https://mirrors.ustc.edu.cn/pypi/simple', 'https://mirrors.aliyun.com/pypi/simple']
        for (let i = 0; i < mirrors.length && code !== 0; i++) {
          const m = mirrors[i]
          if (i > 0) appendInstall(`\n--- 换个镜像再试：${m} ---\n`)
          if (uvCmd) code = await spawnLogged(uvCmd, ['pip', 'install', '--python', venvPy, '-i', m, '-r', reqFile])
          if (code !== 0) code = await spawnLogged(venvPy, ['-m', 'pip', 'install', '-i', m, '-r', reqFile])
        }
        if (code === 0 && existsSync(venvPy)) {
          await persistCfg({ pythonPath: venvPy })   // ⭐ 不然设置页里显式设过 pythonPath 的话，这里就白写了
          appendInstall(`已把 pythonPath 设为 ${venvPy}\n`)
        }
        appendInstall(`=== 结束（exit ${code}，venvReady=${venvReadyNow()}）===\n`)
        log(`装依赖结束：exit=${code} venvReady=${existsSync(venvPy)}`)
      } catch (e) {
        appendInstall(`装依赖崩了：${e?.stack ?? e}\n`)
        log(`装依赖崩了：${e?.message ?? e}`)
      } finally { installing = false }
    })()
    return { ok: true, started: true, log: installLogFile, hint: '正在后台装依赖 —— 进度就显示在下面（走国内镜像，通常几十秒到一两分钟）' }
  }

  /** 「测一下」：真跑一次查询再下结论（判据落在载荷上，不看自报） */
  const checkUp = async () => {
    const out = { ok: false, steps: [] }
    if (!venvReadyNow()) { out.error = '环境还没装好（可能上次装失败了）—— 点「重装主依赖」再试一次'; return out }
    if (!hasCredential()) { out.error = '还没登录：点「扫码登录」，手机 B站 扫一下'; return out }
    try {
      const who = await call('bili_check_credential', {})
      out.who = (typeof who === 'object' ? JSON.stringify(who) : String(who)).slice(0, 140)
      out.steps.push('登录有效')
    } catch (e) { out.error = '登录检查失败：' + (e?.message ?? e); return out }
    try {
      const s = await call('bili_search', { keyword: 'DeepSeek Harness', num: 3 })
      const t = typeof s === 'string' ? s : JSON.stringify(s)
      out.sample = t.slice(0, 160)
      out.steps.push('能搜到东西')
      out.ok = t.length > 2
      if (!out.ok) out.error = '搜到了空结果'
    } catch (e) { out.error = '搜索失败：' + (e?.message ?? e) }
    return out
  }

  let updateCache = null            // { at, latest } —— 检查更新的结果缓存

  const status = () => {
    refreshCfg()
    const st = readJson(dutyStateFile, {})
    const today = dayKey()
    return {
      ok: true,
      home: stateDir,
      config: cfg,
      windows: WINDOWS,
      today,
      // ⭐ 额度只有一个口径：**今天自动刷了几轮**（手动跑不占额度）
      autoRoundsToday: countPickedToday(),
      autoRoundsLeft: Math.max(0, Number(cfg.perDay || 0) - countPickedToday()),
      videosToday: countPicks(reportFileOf()),   // 今天报告里真挑到几条（含手动轮的）
      lastRunAt: st.lastRunAt || null,
      lastWhy: st.lastWhy || null,
      loggedIn: hasCredential(),
      venvReady: venvReadyNow(),
      version: myVersion(),
      installFailed: !installing && !venvReadyNow() && (() => { try { return readFileSync(installLogFile, 'utf8').length > 0 } catch { return false } })(),
      installing,
      installLog: installLogFile,
      // ⭐ 让设置页能显示"装到哪了"（陌生人原来只看到一句"后台在装" ✗）
      installTail: (() => { try { return readFileSync(installLogFile, 'utf8').slice(-1400) } catch { return '' } })(),
      report: join(outDir, `${today}.md`),
      log: logFile,
    }
  }

  // ⭐ 设置页那个「检查更新」：查这个插件自己的仓库（地址从 package.json 读）
  const 自查更新 = createSelfUpdate({ packageRoot: pluginDir, diag: log })

  const handle = async (req, res, url) => {
    refreshCfg()
    const path = url.pathname
    if (req.method === 'GET' && path === '/api/bili-duty/update') {
      const r = await 自查更新.check(url.searchParams.get('refresh') === '1')
      return sendJson(res, 200, { ok: true, ...r })
    }
    // ⭐ 封面代理（2026-10-22）：浏览器直接拉 i0.hdslb.com 会把使用者的 IP 交给图床。
    //    这里由宿主代取 —— **只放行 B站 的图床域名**，别的地址一律拒（不然就成了公开代理）。
    if (req.method === 'GET' && path === '/api/bili-duty/cover') {
      const 原 = String(url.searchParams.get('u') || '')
      const 白名单 = ['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com']
      let 目标 = null
      try {
        // ⚠️ 2026-10-22 修：B站 笔记里存的封面地址是 **http://**，原来只认 https ⇒ 全部 400、图全裂。
        //    现在 http / https 都收，但**取的时候一律强制走 https**。
        const u = new URL(原)
        if (白名单.indexOf(u.hostname) >= 0) 目标 = new URL('https://' + u.hostname + u.pathname + u.search)
      } catch (e) {}
      if (!目标) { res.writeHead(400); return res.end('bad url') }
      try {
        const r = await fetch(目标, { headers: { referer: 'https://www.bilibili.com/' } })
        if (!r.ok) { res.writeHead(502); return res.end('fetch failed ' + r.status) }
        const buf = Buffer.from(await r.arrayBuffer())
        res.writeHead(200, {
          'content-type': r.headers.get('content-type') || 'image/jpeg',
          'cache-control': 'public, max-age=86400',
          'content-length': buf.length,
        })
        return res.end(buf)
      } catch (e) {
        res.writeHead(502); return res.end('fetch error')
      }
    }
    // ⭐ 卡片墙（2026-10-22）：把 reports/<BV>-<日期>.md 读成卡片列表
    if (req.method === 'GET' && path === '/api/bili-duty/cards') {
      const 夹 = join(outDir, 'reports')
      const cards = []
      try {
        for (const f of readdirSync(夹)) {
          if (!f.endsWith('.md')) continue
          const m = /^(BV[0-9A-Za-z]{10})-(\d{4}-\d{2}-\d{2})\.md$/.exec(f)
          if (!m) continue
          let text = ''
          try { text = readFileSync(join(夹, f), 'utf8') } catch (e) {}
          // ⭐ 标题：先读笔记头那条（B站 接口给的真标题），再退回正文里的「**标题**：」；
          //    都没有就留空 —— 卡片上就不显示标题，绝不显示「(没标题)」这种占位。
          const 标题 = (/^>\s*标题：(.+)$/m.exec(text) || [])[1]
            || (/^\*\*标题\*\*[：:]\s*(.+)$/m.exec(text) || [])[1]
            || ''
          const 封面 = (/^>\s*封面：(\S+)/m.exec(text) || [])[1] || ''
          cards.push({
            bvid: m[1], date: m[2], file: f,
            title: 标题.replace(/^#+\s*/, '').trim().slice(0, 80),
            cover: 封面,
          })
        }
      } catch (e) {}
      cards.sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.bvid.localeCompare(b.bvid))
      return sendJson(res, 200, { ok: true, count: cards.length, cards })
    }
    if (req.method === 'GET' && path === '/api/bili-duty/status') return sendJson(res, 200, status())

    if (req.method === 'GET' && path === '/api/bili-duty/config') {
      // ⭐ defaults 一起发：设置页「恢复默认」按钮要用（不然别人不知道默认文案是啥）
      return sendJson(res, 200, { ok: true, config: cfg, defaults: DEFAULTS, windows: WINDOWS, home: stateDir })
    }

    if (req.method === 'POST' && path === '/api/bili-duty/config') {
      const body = await readBody(req)
      const patch = {}
      // ⭐ 白名单 = DEFAULTS 的全字段（动态）：以后加任何配置，这里自动放行，再也不会漏
      for (const k of Object.keys(DEFAULTS)) {
        if (k in body) patch[k] = body[k]
      }
      // ⭐ 范围钳制 + 两份都写（config.json / DSH 原生设置页），统一走 persistCfg —— 见文件上方
      // ⭐ 私信那两个字段的合法值（2026-10-17 摘 PR #9；其余范围钳制统一在 persistCfg 里）
      if ('dmMode' in patch) patch.dmMode = ['off', 'only', 'both'].includes(String(patch.dmMode)) ? String(patch.dmMode) : 'off'
      if ('dmUid' in patch) patch.dmUid = Math.max(0, Math.min(Number(patch.dmUid) || 0, Number.MAX_SAFE_INTEGER))
      const { clean, host } = await persistCfg(patch)
      log(`设置已更新：${JSON.stringify(clean)}（DSH 那边${host.ok ? '已同步' : '没写成：' + host.error}）`)
      return sendJson(res, 200, { ok: true, config: cfg, host })
    }

    // 「现在就去看一眼 @ 和回复」——手动版，不占自动刷的额度
    if (req.method === 'POST' && path === '/api/bili-duty/inbox') {
      try {
        const 收件 = await pickInbox({ 手动: true })
        const box = 收件.items
        const 统计 = 收件.统计
        if (!box.length) {
          // ⭐ 2026-10-24（她说的）：没东西也要**明说一句**，并且说清是被哪道闸挡的 ——
          //    只回一句「没有」的时候，用户分不清是 B站 真没有，还是按钮坏了。
          const 挡的 = []
          if (统计.提过) 挡的.push(统计.提过 + ' 条已经提过一次（设置里「同一条只提醒一次」开着）')
          if (统计.回过) 挡的.push(统计.回过 + ' 条你已经回过')
          if (统计.次数到) 挡的.push(统计.次数到 + ' 条提醒次数到顶了')
          if (统计.额度挡) 挡的.push(统计.额度挡 + ' 条撞上「一天最多回别人几条」')
          if (统计.名单外) 挡的.push(统计.名单外 + ' 条不在「还要理谁」名单里')
          const 话 = 收件.关了
            ? '「收到的 @ 和回复」这个开关是关着的 —— 现在完全不看。要看得先把它打开。'
            : (统计.拉到 === 0
              ? 'B站 那边这会儿没有新的 @、回复或私信。'
              : ('没有能递的：一共拉到 ' + 统计.拉到 + ' 条，' + 挡的.join('；') + '。'))
          log('收件箱（手动）：' + 话)
          return sendJson(res, 200, { ok: true, count: 0, stats: 统计, hint: 话 })
        }
        const text = renderInbox(box)
        const sent = await triggerFeiyuScan('inbox', text, box)
        if (sent) commitInbox(box)
        log('收件箱（手动）：' + box.length + ' 条，投递' + (sent ? '成功' : '失败'))
        return sendJson(res, 200, {
          ok: true, count: box.length, sent,
          hint: sent ? '已经递到会话里了 —— 切过去看使用者怎么回' : '拉到了，但没投递成功（会话没醒着？）',
          preview: text,
        })
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String(e?.message ?? e) })
      }
    }

    if (req.method === 'POST' && path === '/api/bili-duty/run') {
      refreshCfg()
      // ⭐ 跟「自动刷」完全同一条路：往选定会话里发一句话，让伙伴自己去派子代理
      //    （不再拿"当前第一个 agent"当父会话 —— 那样子代理会跑到别的会话里去）
      // ⚠️ 2026-10-24 修：手动跑这一轮**以前不看收件箱** ——
      //    你私信转给它的视频、别人回你的评论，都得等定时那一轮才带上，
      //    所以「现在跑一轮」永远不回复私信。现在跟定时跑一样先拉一遍。
      let extra = ''
      let box = []
      try {
        const 收件 = await pickInbox()
        box = 收件.items
        if (box.length) {
          extra = renderInbox(box)
          log('收件箱（手动那一轮）：递过去 ' + box.length + ' 条')
        }
      } catch (e) { log('收件箱：手动那一轮拉取失败 ' + (e?.message ?? e)) }
      const started = await triggerFeiyuScan('manual', extra, box)
      if (started && box.length) commitInbox(box)
      log('「现在跑一轮」：' + (started ? '已投递到会话' : '没投递成功') + (box.length ? '（带 ' + box.length + ' 条 @/回复/私信）' : ''))
      return sendJson(res, 200, started
        ? {
          ok: true, started: true, inbox: box.length,
          hint: box.length
            ? '已经在选定的会话里叫它去刷了，顺带把 ' + box.length + ' 条 @/回复/私信一起递过去了'
            : '已经在选定的会话里叫它去刷了 —— 切过去看它的回复',
        }
        : { ok: false, error: '没投递成功：先在设置里选一个会话，或确保那个会话醒着（去说句话）' })
    }

    // 列出 DSH 里已配好的 providers + models（设置页下拉选择子代理模型用）
    if (req.method === 'GET' && path === '/api/bili-duty/models') {
      const providers = []
      try {
        for (const p of (ctx.llm?.listProviders?.() || [])) {
          const item = { id: p.id, name: p.name || p.id, models: [] }
          try {
            for (const m of (await ctx.llm.listModels?.(p.id)) || []) item.models.push({ id: m.id, name: m.name || m.id })
          } catch (e) { /* 某个 provider 拉不出模型列表就算了，别整单失败 */ }
          providers.push(item)
        }
      } catch (e) { log('列模型失败：' + (e?.message ?? e)) }
      return sendJson(res, 200, { ok: true, providers })
    }

    // 列出「会话」（自动刷在哪个会话触发用）
    //   以**磁盘上真实存在的会话目录**为准（投影缓存里混着已删会话的残留，不能直接拿它列）
    //   规则：跳过空会话（从没聊过）、跳过已归档、按最近活动排序
    if (req.method === 'GET' && path === '/api/bili-duty/sessions') {
      const list = []
      try {
        const base = join(dirname(stateDir), 'storages')
        const sessRoot = join(dirname(stateDir), 'sessions')
        const cacheDir = join(base, 'session_projcache', 'sessions')
        // ⭐ 归档名单：workspace.json 的 global.archivedSessionIds
        const archived = new Set()
        try {
          const w = readJson(join(base, 'workspace.json'), {})
          for (const id of (w?.global?.archivedSessionIds || [])) archived.add(String(id))
        } catch { /* 读不到就当没有归档 */ }
        const dirs = (p) => {
          try { return readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) } catch { return [] }
        }
        const rows = []
        const 位置 = []
        for (const 一层 of dirs(sessRoot)) {
          // 「未分组」的会话直接躺在 sessions/<id>/ 下，没有中间那层工作区目录
          if (existsSync(join(sessRoot, 一层, 'session.v4.jsonl.zstd'))) {
            位置.push({ ws: '', sid: 一层 })
            continue
          }
          for (const sid of dirs(join(sessRoot, 一层))) 位置.push({ ws: 一层, sid })
        }
        for (const { ws, sid } of 位置) {
          {
            if (!existsSync(join(sessRoot, ws, sid, 'session.v4.jsonl.zstd'))) continue   // 没有日志 = 不算真会话
            if (archived.has(sid)) continue                                 // 跳过归档
            let title = ''
            let at = 0
            let blank = false
            try {
              const r = readJson(join(cacheDir, sid + '.json'), {})?.record?.rows || {}
              title = String(r?.title?.val || '')
              const meta = r?.sessionListMetadata?.val || {}
              at = Number(meta.lastPromptAt || 0)
              blank = Boolean(meta.blank)
            } catch {}
            if (blank) continue                                             // 从没聊过的空会话不列
            rows.push({ id: sid, title: title || sid, at })
          }
        }
        rows.sort((a, b) => b.at - a.at)                                     // 最近聊过的排前面
        for (const r of rows) list.push({ id: r.id, title: r.title })
      } catch (e) { log('列会话失败：' + (e?.message ?? e)) }
      return sendJson(res, 200, { ok: true, sessions: list })
    }

    // 建 venv + 装依赖（**不等它**：几分钟的活，进度写 install.log）
    if (req.method === 'POST' && path === '/api/bili-duty/install') {
      return sendJson(res, 200, runInstall())
    }

    // ⭐ 「复核评论」：拿判重表里最近的记录，去 B站 核一遍到底公开可见没有
    //    （设置页那个按钮、以及每轮结束 90 秒后自动跑一次，都走这里）
    if (req.method === 'POST' && path === '/api/bili-duty/verify') return sendJson(res, 200, await runVerify('manual'))

    // 「看今天的报告」：把报告的文本读出来给设置页显示（浏览器不能直接开本地文件 ✗）
    if (req.method === 'GET' && path === '/api/bili-duty/report') {
      const day = String(url.searchParams.get('day') || dayKey()).replace(/[^0-9-]/g, '') || dayKey()
      const file = join(outDir, day + '.md')
      let text = ''
      let exists = false
      try { exists = existsSync(file); if (exists) text = readFileSync(file, 'utf8').slice(0, 200000) } catch { /* 读不到就给空 */ }
      return sendJson(res, 200, { ok: true, day, exists, file, text })
    }

    // 「打开文件夹」：浏览器开不了本地目录 ⇒ 让宿主去开（只认 out / home 两个，别的不受理）
    if (req.method === 'POST' && path === '/api/bili-duty/open') {
      const body = await readBody(req)
      const dir = String(body?.what || 'out') === 'home' ? stateDir : outDir
      if (process.platform !== 'win32') return sendJson(res, 200, { ok: false, error: '这个按钮目前只做了 Windows' })
      // ⭐ 三种方式依次试（PATH 不全时 explorer.exe 会找不到 ✗；spawn 的失败是**异步**的，
      //    try/catch 抓不到 ⇒ 必须挂 'error' 监听，否则会升级成未捕获异常）
      // ⭐ 顺序很重要：把**最可能真的弹出窗口**的放第一（cmd start 走 shell 的 ShellExecute ✓）
      //    并且**不要再传 windowsHide**（2026-10-15 实测：传了以后"成功"但窗口不出现 ✗）
      const attempts = [
        ['cmd.exe', ['/c', 'start', '', dir]],
        [join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [dir]],
        ['powershell.exe', ['-NoProfile', '-Command', "Start-Process -FilePath '" + dir.replace(/'/g, "''") + "'"]],
      ]
      let lastErr = ''
      for (const [cmd, args] of attempts) {
        const err = await new Promise((resolve) => {
          let done = false
          let child
          try { child = spawn(cmd, args, { detached: true, stdio: 'ignore' }) } catch (e) { resolve(String(e?.message ?? e)); return }
          child.on('error', (e) => { if (!done) { done = true; resolve(String(e?.message ?? e)) } })
          setTimeout(() => { if (!done) { done = true; try { child.unref() } catch { /* 无所谓 */ } resolve('') } }, 500)
        })
        if (!err) { log('打开文件夹：用了 ' + cmd + '（没报错；窗口不一定真弹出来了）'); return sendJson(res, 200, { ok: true, opened: dir, via: cmd }) }
        lastErr = err
        log('打开文件夹失败（' + cmd + '）：' + err)
      }
      return sendJson(res, 200, { ok: false, error: lastErr, dir })
    }

    // 「测一下」：真跑一次，回答"能不能用"
    if (req.method === 'POST' && path === '/api/bili-duty/check') {
      return sendJson(res, 200, await checkUp())
    }

    // ── 扫码登录（设置页用）──
    if (req.method === 'POST' && path === '/api/bili-duty/login/start') {
      const { key, url } = await loginStart()
      const png = await renderQrPng(cfg.pythonPath, stateDir, url)
      let qr = null
      if (png) { try { qr = 'data:image/png;base64,' + readFileSync(png).toString('base64') } catch { qr = null } }
      log(`出码：${url}${qr ? '（已画成 PNG）' : '（没画出 PNG —— venv 里大概还没有 qrcode）'}`)
      return sendJson(res, 200, { ok: true, key, url, qr })
    }

    if (req.method === 'POST' && path === '/api/bili-duty/login/poll') {
      const body = await readBody(req)
      const r = await loginPoll(String(body.key || ''))
      if (r.state === 'ok') {
        const file = saveCredential(stateDir, r.credential)
        log(`登录成功，凭证已写入 ${file}`)
        return sendJson(res, 200, { ok: true, state: 'ok', file })
      }
      return sendJson(res, 200, { ok: r.state !== 'unknown', state: r.state, code: r.code, message: r.message })
    }

    return sendJson(res, 404, { ok: false, error: `unknown ${req.method} ${path}` })
  }

  try {
    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/api/bili-duty',
      handler: async (req, res) => {
        try { await handle(req, res, new URL(req.url, 'http://127.0.0.1')) } catch (e) {
          sendJson(res, 500, { ok: false, error: e?.message ?? String(e) })
        }
      },
    }), 'bili-duty: /api/bili-duty 路由')
  } catch (e) { log(`HTTP 路由没挂上：${e?.message ?? e}`) }

  ctx.effect(() => () => { try { mcp?.stop() } catch { /* 收摊 */ } }, 'bili-duty: 收 MCP 子进程')
  log(`已挂载（家=${stateDir}，python=${cfg.pythonPath}，自动刷=${自动模式()}，间隔=${Math.max(5, Number(cfg.gapMin) || 180)} 分钟）`)
}
