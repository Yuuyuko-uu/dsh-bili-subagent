// 当日报告去重（2026-12-29，PR #10）：同一轮 output 被写两次（重试 / 二次收尾）不能叠两份。
// 用完整块判断，不用子串 —— 否则长报告里碰巧含一句短话会把下一轮真报告误吞。
import test from 'node:test'
import assert from 'node:assert/strict'
import { 报告块, 报告已写过 } from '../lib/report.mjs'

test('同一份 output 写过就不再追加', () => {
  const out = '### BV1xx\n**标题**：测试\n内容……'
  const 旧 = '之前的老报告\n' + 报告块(out)
  assert.equal(报告已写过(旧, out), true)
})

test('只是子串不算重复（不能拿 output.trim() 做 includes）', () => {
  const 旧 = 报告块('### BV1xx\n完整长报告。\n**档位：可以看**\n结尾。')
  assert.equal(报告已写过(旧, '完整长报告。'), false, '长报告里含一句短话，不是同一块')
  assert.equal(报告已写过(旧, '结尾。'), false)
})

test('前后空白不同的 output 不算同一块（原文照写，不能悄悄吞）', () => {
  const 旧 = 报告块('正常输出')
  assert.equal(报告已写过(旧, '正常输出\n'), false)
  assert.equal(报告已写过(旧, ' 正常输出'), false)
})

test('空文件 / 非字符串 / 没有旧文件都当没写过', () => {
  for (const 旧 of ['', null, undefined]) assert.equal(报告已写过(旧, '新的一轮'), false)
})

test('块格式保持原样：空行、分隔线、末尾换行', () => {
  assert.equal(报告块('abc'), '\n\n---\n\nabc\n')
})
