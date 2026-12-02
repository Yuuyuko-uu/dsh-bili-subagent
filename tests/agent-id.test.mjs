// 会话 / agent 身份读取（2026-12-01）
//
// 现场：bili_scan 每次都返回
//   「派子代理失败：Cannot read properties of undefined (reading 'id')」
// 而且 duty.log 里一条记录都没有 —— 说明它在打出任何日志之前就死了。
//
// 根因：scanWith 里写的是 `if (!父 || !父.id)`。这台 DSH 上 `agent.id` 是 getter，
// 内部读 `session.id`；会话没就绪时这一读直接抛，于是整条路径当场断掉。
// 修法：读身份一律走 sessionIdOf（每一项 try），判断走 会话有身份。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionIdOf, 会话键, 会话有身份 } from '../index.js'

test('sessionIdOf：空值一律给空串，不抛', () => {
  assert.equal(sessionIdOf(undefined), '')
  assert.equal(sessionIdOf(null), '')
  assert.equal(sessionIdOf({}), '')
})

test('sessionIdOf：认得几种写法', () => {
  assert.equal(sessionIdOf({ id: 'session-abc' }), 'session-abc')
  assert.equal(sessionIdOf({ sessionId: 'abc' }), 'abc')
  assert.equal(sessionIdOf({ key: 'k' }), 'k')
  assert.equal(sessionIdOf({ sessionKey: 'sk' }), 'sk')
  assert.equal(sessionIdOf({ sid: 's' }), 's')
})

test('sessionIdOf：getter 抛错时不当回事，继续找下一个键', () => {
  const 炸 = {
    get id() { throw new TypeError("Cannot read properties of undefined (reading 'id')") },
    sessionId: 'ok',
  }
  assert.equal(sessionIdOf(炸), 'ok')
})

test('sessionIdOf：全都读不到就回空串（绝不把异常漏出去）', () => {
  const 炸 = {
    get id() { throw new TypeError('boom') },
    get sessionId() { throw new TypeError('boom') },
  }
  assert.equal(sessionIdOf(炸), '')
})

test('会话键：去掉 session- 前缀再比', () => {
  assert.equal(会话键('session-abc'), 'abc')
  assert.equal(会话键('abc'), 'abc')
  assert.equal(会话键('  session-abc '), 'abc')
  assert.equal(会话键(undefined), '')
})

test('会话有身份：agent 只看得到 session 也算有身份', () => {
  assert.equal(会话有身份({ session: { id: 'session-abc' } }), true)
  assert.equal(会话有身份({ id: 'session-abc' }), true)
})

test('会话有身份：空值 / 空对象 → false', () => {
  assert.equal(会话有身份(undefined), false)
  assert.equal(会话有身份(null), false)
  assert.equal(会话有身份({}), false)
  assert.equal(会话有身份({ session: {} }), false)
})

test('回归：`id` 是抛错的 getter 时，会话有身份 返回 false 而不是炸', () => {
  const 坏agent = {
    get id() { throw new TypeError("Cannot read properties of undefined (reading 'id')") },
  }
  assert.doesNotThrow(() => 会话有身份(坏agent))
  assert.equal(会话有身份(坏agent), false)
})

test('回归：agent 的 session 没就绪（session 是 undefined）也不炸', () => {
  const 半熟 = {
    get id() { return this.session.id },
    session: undefined,
  }
  assert.doesNotThrow(() => 会话有身份(半熟))
  assert.equal(会话有身份(半熟), false)
})
