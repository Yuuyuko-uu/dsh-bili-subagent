// 自动唤醒（2026-12-29）：目标会话「没加载」时用 ctx.agents.resume 把原来那间会话叫醒，
// 不再用 createScanSession() 另开一个没上下文的新对话。
// 自动刷要的是「原来那间会话里的伙伴去调 bili_scan 子代理」，不是陌生人从头开始。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const 源 = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

test('取目标会话：拿不到 live agent 时走自动唤醒（ctx.agents.resume）', () => {
  assert.match(源, /ctx\.agents\.resume\(\{ resumeSessionId: target \}\)/)
  assert.match(源, /if \(!agent\) agent = await 自动唤醒会话\(target\)/)
})

test('取目标会话：不再调用 createScanSession 另开临时会话', () => {
  const i = 源.indexOf('const 取目标会话 =')
  const j = 源.indexOf('// ⭐ 到点自动发动态', i)
  assert.ok(i > 0 && j > i)
  const 段 = 源.slice(i, j).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(段.includes('createScanSession'), false, '取目标会话里不该再临时新建会话')
  assert.equal(段.includes('允许临时'), false)
  assert.equal(段.includes('临时会话'), false)
})

test('自动刷触发：不再传 允许临时', () => {
  assert.equal(源.includes('允许临时: true'), false)
  assert.match(源, /const 递 = await 取目标会话\('自动刷'\)/)
})

test('扫描只用子代理：子代理派不出去时不再另开临时会话兜底', () => {
  assert.equal(源.includes('兜底派活'), false, '旧的「新建会话派活」兜底已删掉')
  assert.equal(源.includes('createScanSession'), false)
  assert.equal(源.includes('改用兜底：新建会话派活'), false)
  assert.match(源, /子代理接口派不出活/)
})

test('唤醒拿到的 AgentHandle 留着，插件卸载时一起 dispose', () => {
  assert.match(源, /唤醒句柄\.set\(k, handle\)/)
  assert.match(源, /ctx\.effect\(\(\) => \(\) => \{[\s\S]{0,400}唤醒句柄\.values\(\)/)
  assert.match(源, /Promise\.resolve\(h\?\.dispose\?\.\(\)\)\.catch/)
})

test('唤醒失败不抛：旧 DSH 没有 resume 时返回 null', () => {
  assert.match(源, /if \(typeof ctx\.agents\?\.resume !== 'function'\) return null/)
  assert.match(源, /自动唤醒失败（/)
})
