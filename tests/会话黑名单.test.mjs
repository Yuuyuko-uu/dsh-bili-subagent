// 会话黑名单：名单里的会话不接收自动刷 / 到点动态 / 提醒，自动挑会话时也跳过。
// 判据统一走 会话键（session-… 与裸 uuid 两种写法等价）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const 源 = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

function 段(起, 止) {
  const i = 源.indexOf(起)
  const j = i > 0 ? 源.indexOf(止, i + 起.length) : -1
  assert.ok(i > 0 && j > i, '找不到代码段：' + 起)
  return 源.slice(i, j)
}

test('schema 里有 sessionBlacklist 字段（数组，默认空）', () => {
  assert.ok(源.includes("sessionBlacklist: z.array(z.string()).default([]).extra('volatile', true)"))
})

test('DEFAULTS 里开了 sessionBlacklist', () => {
  const i = 源.indexOf("targetSession: '',")
  assert.ok(i > 0)
  assert.ok(源.slice(i, i + 80).includes('sessionBlacklist: [],'))
})

test('在黑名单 用 会话键 比较（两种 id 写法等价）', () => {
  const s = 段('const 在黑名单 =', 'const pickRecentSession')
  assert.ok(s.includes('会话键(sid)'))
  assert.ok(s.includes('会话键(x) === k'))
  assert.ok(s.includes('cfg.sessionBlacklist'))
})

test('取目标会话：黑名单命中就跳过（不唤醒、不 followup）', () => {
  const s = 段('const 取目标会话 =', '自动唤醒会话(target)')
  assert.ok(s.includes('在黑名单(target)'))
  assert.ok(s.includes('return null'))
})

test('自动挑会话：跳过黑名单里的会话', () => {
  const s = 段('const pickRecentSession =', 'return best ? best.id')
  assert.ok(s.includes('在黑名单(sid)) continue'))
})
