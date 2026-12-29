/** Notification checkpoints and scheduling, independent of DSH and Bilibili. */

/**
 * ⭐ 1.0.5：**没有 bvid 也要收的那几类**。
 *
 * 用户报「动态里的 @ 收不到」。上游 `_norm_feed()` 只给视频（business_id=1）转 bvid，
 * 动态（17）/ 专栏（11）/ 音频（12）的 `bvid` 一律是空串 —— 于是这里 `if (item.bvid)` 把它们
 * **全丢在门口**，会话那边自然一条提醒都收不到。`business_id` 是上游一直带过来的，用它认。
 */
const 要收的非视频 = new Set([11, 12, 17])

export async function readAtReplies(call, { strict = false, log = () => {} } = {}) {
  const items = []
  for (const toolName of ['bili_received_at_and_likes', 'bili_received_replies']) {
    try {
      const raw = await call(toolName, {})
      const result = typeof raw === 'string' ? JSON.parse(raw) : raw
      if (strict && (!result || result.ok === false || result.error)) {
        throw new Error(result?.error || 'notification query failed')
      }
      const list = result && Array.isArray(result.items) ? result.items : []
      for (const item of list) {
        if (!item) continue
        if (item.bvid || 要收的非视频.has(Number(item.business_id))) items.push(item)
      }
    } catch (error) {
      if (strict) throw error
      log('收件箱：' + toolName + ' 失败 ' + (error?.message ?? error))
    }
  }
  return items
}

/**
 * ⭐ 1.0.8：私信这一路以前有两本账 ——「随叫随到」只写 watch.json，
 * 谷时自动刷只看 inbox.json。于是同一条未读私信先被 watch 递一次，
 * 自动刷又当成「私信转来的」递第二次（用户实测：05:34:29 提醒递过去 2 条，
 * 05:35:09 收件箱又递过去 2 条）。@ / 回复早就共用 inbox.json，私信漏了。
 *
 * 现在：
 *   · 两边**读**的时候都看两本账（旧的 watch.json 记录也能拦住）；
 *   · watch 递出私信时**两本都写**（inbox.json 走 commitInbox，n 记 1）。
 * 键必须完全一样：都叫 `dm:<key>`，key 缺失时退回 bv、再退回时间。
 */
export function 私信键(m) {
  return 'dm:' + String((m && (m.key || m.bv || m.ts)) ?? '')
}

/** 这条私信在任一本账里已经递过没有。watch 那份只存 { ts }；inbox 那份存 { n, replied… }。 */
export function 私信递过(watchSeen, inboxSeen, 键) {
  if (watchSeen && watchSeen[键]) return true
  const r = inboxSeen && inboxSeen[键]
  return Boolean(r && (Number(r.n || 0) > 0 || r.replied))
}

/** 把 watch 递出去的私信条目转成 commitInbox 认的形状（kind + id 拼起来还是 `dm:<key>`）。 */
export function 私信记进收件账(x) {
  return {
    kind: 'dm',
    id: String(x?.键 || '').replace(/^dm:/, ''),
    mid: Number(x?.mid || 0),
  }
}

export async function readWatchUnread(call) {
  const raw = await call('bili_unread_messages', {}, { timeoutMs: 30_000 })
  const counts = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!counts || counts.error || counts.ok === false) {
    throw new Error('提醒：未读数读不到 ' + (counts?.error ?? ''))
  }
  return counts
}

/**
 * ⭐ 0.9.4（用户报的「私信一直读不到」）：从私信会话列表里挑出**真的有未读**的那几个。
 * 最多挑 3 个 —— 再多就一次读太多条内容了。
 */
export function pickUnreadSessions(sessions) {
  const 们 = Array.isArray(sessions) ? sessions : []
  return 们.filter((x) => Number(x && x.unread) > 0).slice(0, 3)
}

/**
 * ⭐ 0.9.4：私信这一路到底要不要跑。
 *
 * ⚠ **不能只看消息中心的未读汇总**：`bili_unread_messages` 里的 `chat` 在有的号上
 *   **永远是 0**（用户实测：私信列表 unread=1、汇总 chat=0），于是「有未读吗」永远答没有，
 *   定时器一次都不跑。而 `bili_dm_sessions` 返回的每个会话自带 `unread`，那个是准的。
 *
 * 口径：
 *   · 会话列表读到了（数组，哪怕是空数组）→ **以列表为准**（列表里没人有未读就是没有）；
 *   · 列表读不到（null / undefined）→ 退回看汇总的 chat，聊胜于无。
 */
export function 私信有新(数, 会话们) {
  if (Array.isArray(会话们)) {
    const 有新 = pickUnreadSessions(会话们)
    return { 有新, 有私信: 有新.length > 0, 来源: '列表' }
  }
  const chat = Number((数 && 数.chat) || 0)
  return { 有新: [], 有私信: chat > 0, 来源: '汇总' }
}

export async function deliverWatchBatch({ privateMessages, mentions, deliver, acknowledge }) {
  const batch = [...privateMessages, ...mentions].slice(0, 6)
  if (!batch.length || await deliver(batch) === false) return
  const sent = new Set(batch)
  await acknowledge(privateMessages.filter((x) => sent.has(x)), mentions.filter((x) => sent.has(x)))
}

/**
 * ⭐ 1.0.5：**这一跳到底要不要去看 @ / 回复**。
 *
 * 用户报「动态收不到提醒」，根子在这里：以前只看 `at` 和 `recv_reply` 两个数，
 * 两个都是 0 就一个请求都不发。可 ① 动态那类的 @ / 回复不一定落进这两个计数；
 * ② 汇总本身会撒谎 —— 私信那次已经证过一次（chat 永远 0，列表里却有未读）。
 *
 * 所以：计数**几个一起看**（at / reply / recv_reply，任一有数就去），
 * 全都没有也不认死 —— 每 `全扫间隔` 硬扫一遍收件箱兜底。
 */
export function 要不要看提醒(数, { 上次全扫 = 0, now = Date.now(), 全扫间隔 = 10 * 60 * 1000 } = {}) {
  const 计数们 = ['at', 'reply', 'recv_reply'].map((k) => Number((数 && 数[k]) || 0))
  const 汇总有数 = 计数们.some((n) => n > 0)
  const 到全扫时间 = now - Number(上次全扫 || 0) >= 全扫间隔
  return { 汇总有数, 该全扫: !汇总有数 && 到全扫时间, 要跑: 汇总有数 || 到全扫时间 }
}

export function createWatchTick({ refresh, enabled, intervalMs, run, onError, now = Date.now }) {
  let busy = false
  let nextAt = 0
  return async () => {
    try {
      refresh()
      if (!enabled() || busy || now() < nextAt) return
      nextAt = now() + intervalMs()
      busy = true
      try {
        await run()
      } catch (error) {
        nextAt = now() + intervalMs() * 3
        onError(error)
      } finally {
        busy = false
      }
    } catch (error) {
      onError(error)
    }
  }
}
