// 「目标会话没醒着就临时开一间」这条兜底，只该给**自动刷**用。
//
// 理由（2026-12-08 收窄 PR #9 的改动）：
//   · 自动刷：产物是 out/ 里的报告文件，不需要人在场 → 会话没加载就临时开一间，这一轮不白费；
//   · 提醒：开一间临时会话去说「有人 @ 你」，那个会话里没人应答，纯白开；
//   · 到点发动态：更不该让一间没有上下文的会话替使用者对外发言。
//
// 这三条都在 index.js 里、都碰宿主服务，没法单测行为，所以直接盯源码形状。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const 源 = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('取目标会话：允许临时 默认 false', () => {
  assert.match(源, /const 取目标会话 = async \([^)]*\{ 允许临时 = false \} = \{\}\)/,
    '签名里必须写着默认关')
})

test('临时开会话那一段必须被 允许临时 挡住', () => {
  assert.match(源, /if \(!agent && 允许临时\) \{/)
  // 兜底那一段里要能读到「改用临时会话」这句日志
  assert.match(源, /这一轮改用临时会话/)
})

test('只有自动刷传 允许临时，提醒和到点发动态都不传', () => {
  const 传 = [...源.matchAll(/允许临时:\s*true/g)]
  assert.equal(传.length, 1, '允许临时: true 只该出现一次')
  assert.match(源, /取目标会话\('自动刷',\s*''\s*,\s*\{ 允许临时: true \}\)/)
  for (const 谁 of ['提醒', '到点发动态']) {
    const 行 = 源.split(String.fromCharCode(10)).find((l) => l.includes("取目标会话('" + 谁 + "'"))
    assert.ok(行, '找不到 ' + 谁 + ' 的调用')
    assert.equal(行.includes('允许临时'), false, 谁 + ' 不该临时开会话')
  }
})
