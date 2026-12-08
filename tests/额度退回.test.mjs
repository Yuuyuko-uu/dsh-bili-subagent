// 自动刷「这一轮没投出去 → 额度退回」的账，跨天不能把昨天的数带进今天。
//
// 用户报的现场（2026-12-05）：
//   12-05 凌晨 01:14、01:25 两次投递失败（目标会话没醒着），日志写着「额度已退回」；
//   01:36 真跑成一轮，结果界面显示「今天已跑 5 轮」，实际只跑了 1 轮 ——
//   剩下的额度全被昨天的数字吃掉，中午和晚上都不会再自动跑了。
//
// 根子：退回时用的是 bumpState **之前**读到的 st.count（那时 st.day 还是昨天、count 是昨天的 4），
//      而 bumpState 已经把 day 换成今天、计数清零过 ⇒ 昨天的 4 被当成今天的账写回去。
import test from 'node:test'
import assert from 'node:assert/strict'
import { 退额补丁 } from '../index.js'

const 昨天 = '2026-12-04'
const 今天 = '2026-12-05'

test('跨天第一轮失败：只退今天的账，昨天的数不带过来', () => {
  const st = { day: 昨天, count: 4, picked: 4, windows: { '2026-12-04:noon': true }, lastRunAt: '2026-12-04T13:00:00.000Z', lastWhy: 'noon' }
  const 补 = 退额补丁(st, { today: 今天, used: 0 })
  assert.equal(补.count, 0, '今天还一轮没跑，退回后必须还是 0')
  assert.equal(补.picked, 0)
  assert.deepEqual(补.windows, {}, '昨天的窗口标记不该留到今天')
  assert.equal(补.lastRunAt, null, '昨天的时间戳不该留到今天')
  assert.equal(补.lastWhy, null)
})

test('跨天失败后退回，再跑成一轮只算第 1 轮（不是第 5 轮）', () => {
  const st = { day: 昨天, count: 4, picked: 4 }
  // 退回之后，今天的已用轮数
  let used = 退额补丁(st, { today: 今天, used: 0 }).picked
  assert.equal(used, 0)
  // 真跑成那一轮：rounds = used + 1
  assert.equal(used + 1, 1, '凌晨真跑成的那一轮必须算第 1 轮')
})

test('同一天失败：按当天已用的数退回，窗口和间隔原样留着', () => {
  const st = { day: 今天, count: 2, picked: 2, windows: { '2026-12-05:noon': true }, lastRunAt: '2026-12-05T02:00:00.000Z', lastWhy: 'noon' }
  const 补 = 退额补丁(st, { today: 今天, used: 2 })
  assert.equal(补.count, 2)
  assert.equal(补.picked, 2)
  assert.deepEqual(补.windows, { '2026-12-05:noon': true })
  assert.equal(补.lastRunAt, '2026-12-05T02:00:00.000Z', '同一天要退回到这一轮之前的时间')
  assert.equal(补.lastWhy, 'noon')
})

test('脏数据兜底：空 state / 负的 used 都不会算出负数', () => {
  for (const st of [null, undefined, {}, { day: 昨天, count: -5 }]) {
    const 补 = 退额补丁(st, { today: 今天, used: -3 })
    assert.equal(补.count, 0)
    assert.equal(补.picked, 0)
    assert.deepEqual(补.windows, {})
    assert.equal(补.lastRunAt, null)
  }
})
