// 私信重复提醒（2026-12-29 用户报的）：
//   watchOnce 收私信只写 watch.json 的 seen；谷时 pickInbox 只查 inbox.json。
//   同一条未读私信先被 watch 递一次，自动刷又当成「私信转来的」递一次 → 回两遍。
// 修法：两边都读两本账，watch 递出时两本都写（inbox.json 走 commitInbox）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { 私信键, 私信递过, 私信记进收件账 } from '../lib/watch.mjs'

const 源 = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('私信键：key / bv / ts 的退路一致，两边拼出来的键完全相同', () => {
  assert.equal(私信键({ key: '7698', bv: 'BVx', ts: 1 }), 'dm:7698')
  assert.equal(私信键({ bv: 'BVx', ts: 1 }), 'dm:BVx')
  assert.equal(私信键({ ts: 1792847800126 }), 'dm:1792847800126')
  assert.equal(私信键(null), 'dm:')
  // 自动刷那边：收件键 = kind + ':' + (rpid || id)
  const 收件条目 = 私信记进收件账({ 键: 'dm:7698', mid: 42 })
  assert.equal(收件条目.kind + ':' + 收件条目.id, 'dm:7698')
  assert.equal(收件条目.mid, 42)
})

test('私信递过：任一本账记过就算递过（旧的 watch.json 也认）', () => {
  const k = 'dm:7698'
  assert.equal(私信递过({}, {}, k), false)
  assert.equal(私信递过(null, null, k), false)
  assert.equal(私信递过({ [k]: { ts: 1 } }, {}, k), true, 'watch 递过的要拦住自动刷')
  assert.equal(私信递过({}, { [k]: { n: 1 } }, k), true, 'inbox 递过的要拦住 watch')
  assert.equal(私信递过({}, { [k]: { n: 0, replied: true } }, k), true)
  assert.equal(私信递过({}, { [k]: { n: 0, replied: false } }, k), false, '只是空记录不算递过')
  assert.equal(私信递过({}, { 'dm:other': { n: 1 } }, k), false)
})

test('watch 递出私信时真的写进了 inbox.json（commitInbox），不是只写 watch.json', () => {
  assert.match(源, /commitInbox\(sentPrivate\.map\(私信记进收件账\)\)/)
})

test('两边读私信时都查对方那本账', () => {
  // 收私信（watch 路）用 私信递过(box.seen, 收件已见, k)
  assert.match(源, /if \(私信递过\(box\.seen, 收件已见, k\)\) continue/)
  // pickInbox（谷时自动刷）对 dm 也查 watchSeen
  assert.match(源, /if \(it\.kind === 'dm' && 私信递过\(watchSeen, \{\}, k\)\) \{ 统计\.提过\+\+; continue \}/)
})
