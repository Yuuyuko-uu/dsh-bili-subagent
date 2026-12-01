import test from 'node:test'
import assert from 'node:assert/strict'
import { deliverWatchBatch, readWatchUnread, readAtReplies, createWatchTick } from '../lib/watch.mjs'

const items = (count, kind) => Array.from({ length: count }, (_, i) => ({ id: `${kind}:${i}` }))

for (const tool of ['bili_received_at_and_likes', 'bili_received_replies']) {
  for (const failure of ['transport', 'api', 'invalid-json']) {
    test(`strict ${tool} ${failure} failure reaches scheduler backoff without acknowledgement`, async () => {
      let clock = 1000, runs = 0, acknowledged = 0, errors = 0
      const tick = createWatchTick({ refresh() {}, enabled: () => true,
        intervalMs: () => 100, now: () => clock,
        run: async () => {
          runs++
          const mentions = await readAtReplies(async (name) => {
            if (name !== tool) return { items: [{ bvid: 'BVfixture' }] }
            if (failure === 'transport') throw Error('offline')
            return failure === 'api' ? { ok: false, error: 'rate limited' } : '{'
          }, { strict: true })
          await deliverWatchBatch({ privateMessages: [], mentions,
            deliver: async () => true, acknowledge: () => { acknowledged++ },
          })
        },
        onError: () => { errors++ },
      })
      await tick()
      clock += 299
      await tick()
      assert.equal(runs, 1)
      clock++
      await tick()
      assert.equal(runs, 2)
      assert.equal(errors, 2)
      assert.equal(acknowledged, 0)
    })
  }
}

test('ordinary inbox calls keep best-effort results after either query fails', async () => {
  for (const failedTool of ['bili_received_at_and_likes', 'bili_received_replies']) {
    const calls = [], logs = []
    const result = await readAtReplies(async (name) => {
      calls.push(name)
      if (name === failedTool) throw Error('offline')
      return { items: [{ bvid: 'BVfixture' }, { content: 'no video' }] }
    }, { log: (line) => logs.push(line) })
    assert.equal(calls.length, 2)
    assert.deepEqual(result, [{ bvid: 'BVfixture' }])
    assert.equal(logs.length, 1)
  }
})

// ⭐ 1.0.5（用户报的「动态收不到提醒」）：上游 `_norm_feed()` 只给**视频**转 bvid，
//   动态（17）/ 专栏（11）/ 音频（12）的 bvid 一律是空串 —— 以前这里 `if (item.bvid)`
//   把它们全丢在门口，会话那边自然一条都收不到。现在按 business_id 认。
test('动态 / 专栏 / 音频的提醒没有 bvid 也要收', async () => {
  const result = await readAtReplies(async (name) => (name === 'bili_received_at_and_likes'
    ? {
        items: [
          { bvid: 'BVvideo', business_id: 1 },
          { business_id: 17, dynamic_id: '123', content: '动态里的@' },
          { business_id: 11, subject: 456, content: '专栏里的回复' },
          { business_id: 12, subject: 789 },
          { business_id: 0, content: '不知道哪来的' },
        ],
      }
    : { items: [] }))
  assert.deepEqual(result.map((x) => x.business_id), [1, 17, 11, 12],
    '视频照收，动态/专栏/音频也得收；连类型都没有的才丢')
})

// ⭐ 1.0.5（用户报的「动态收不到提醒」）：门槛只认 at / recv_reply 时，动态那类
//   一个请求都不发，提醒永远递不上来。现在计数一起看，全 0 也到点全扫兜底。
test('门槛：任一个计数有数就去看；全 0 到点也扫一次', async () => {
  const { 要不要看提醒 } = await import('../lib/watch.mjs')
  const 间隔 = 10 * 60 * 1000
  assert.equal(要不要看提醒({ at: 1 }, { 上次全扫: 0, now: 1000 }).要跑, true)
  assert.equal(要不要看提醒({ reply: 2 }, { now: 1000 }).要跑, true, 'reply 也是「回复我的」，不能漏')
  assert.equal(要不要看提醒({ recv_reply: 3 }, { now: 1000 }).要跑, true)

  const 早 = 要不要看提醒({ at: 0, reply: 0, recv_reply: 0 }, { 上次全扫: 1000, now: 1000 + 间隔 - 1 })
  assert.equal(早.要跑, false, '计数全 0 且没到全扫时间 → 不发请求，省额度')

  const 到点 = 要不要看提醒({ at: 0, reply: 0, recv_reply: 0 }, { 上次全扫: 1000, now: 1000 + 间隔 })
  assert.equal(到点.要跑, true, '计数全 0 也得每 10 分钟硬扫一遍（汇总会撒谎）')
  assert.equal(到点.该全扫, true)

  // 计数有数的时候走正常路，不算「全扫」—— 不套 72 小时那条限制
  assert.equal(要不要看提醒({ at: 1 }, { 上次全扫: 0, now: 10 * 间隔 }).该全扫, false)
})

test('seven private messages: acknowledge six, then deliver the remaining one', async () => {
  const pending = items(7, 'dm')
  const seen = new Set()
  const batches = []
  const poll = () => deliverWatchBatch({
    privateMessages: pending.filter((x) => !seen.has(x)), mentions: [],
    deliver: async (batch) => { batches.push(batch); return true },
    acknowledge: (dm, at) => { assert.equal(at.length, 0); dm.forEach((x) => seen.add(x)) },
  })
  await poll()
  assert.equal(seen.size, 6)
  assert.ok(!seen.has(pending[6]))
  await poll()
  assert.deepEqual(batches.map((x) => x.length), [6, 1])
  assert.equal(seen.size, 7)
})

test('mixed private messages and mentions acknowledge only the delivered subset', async () => {
  const dm = items(4, 'dm'), at = items(3, 'at')
  let sent, acknowledged
  await deliverWatchBatch({ privateMessages: dm, mentions: at,
    deliver: async (batch) => { sent = batch; return true },
    acknowledge: (...args) => { acknowledged = args },
  })
  assert.deepEqual(sent, [...dm, ...at.slice(0, 2)])
  assert.deepEqual(acknowledged, [dm, at.slice(0, 2)])
})

test('missing target or rejected delivery never acknowledges a message', async () => {
  for (const deliver of [async () => false, async () => { throw Error('delivery failed') }]) {
    let acknowledged = false
    const attempt = deliverWatchBatch({ privateMessages: items(1, 'dm'), mentions: [], deliver,
      acknowledge: () => { acknowledged = true },
    })
    await attempt.catch(() => {})
    assert.equal(acknowledged, false)
  }
})

for (const failure of ['transport', 'api', 'invalid-json']) {
  test(`${failure} failure backs off three intervals before retrying`, async () => {
    let clock = 1000, calls = 0, errors = 0
    const tick = createWatchTick({ refresh() {}, enabled: () => true,
      intervalMs: () => 120_000, now: () => clock,
      run: () => readWatchUnread(async () => {
        calls++
        if (failure === 'transport') throw Error('offline')
        return failure === 'api' ? { error: 'rate limited' } : '{'
      }),
      onError: () => { errors++ },
    })
    await tick()
    clock += 120_000
    await tick()
    assert.equal(calls, 1)
    clock += 239_999
    await tick()
    assert.equal(calls, 1)
    clock++
    await tick()
    assert.equal(calls, 2)
    assert.equal(errors, 2)
  })
}

test('disabled or overlapping ticks do not run; successful poll keeps normal interval', async () => {
  let clock = 1000, enabled = false, calls = 0, release
  const tick = createWatchTick({ refresh() {}, enabled: () => enabled,
    intervalMs: () => 100, now: () => clock,
    run: () => { calls++; return new Promise((resolve) => { release = resolve }) },
    onError: (error) => { throw error },
  })
  await tick()
  assert.equal(calls, 0)
  enabled = true
  const first = tick()
  clock += 100
  await tick()
  assert.equal(calls, 1)
  release()
  await first
  const second = tick()
  assert.equal(calls, 2)
  release()
  await second
})

// ⭐ 0.9.4（用户报的「私信一直读不到」）：门槛不能只信消息中心的未读汇总。
//   实测有的号 bili_unread_messages 里的 chat **永远是 0**，而私信列表里的 unread 是准的。
test('私信门槛：列表里有未读、汇总 chat=0 → 仍然算「有私信」', async () => {
  const { 私信有新 } = await import('../lib/watch.mjs')
  const 会话们 = [
    { talker_uid: 1, unread: 0 },
    { talker_uid: 170065200, unread: 1, nick: '7D13' },
  ]
  const 判 = 私信有新({ chat: 0, at: 0, recv_reply: 0 }, 会话们)
  assert.equal(判.有私信, true, '列表说有未读，就必须跑')
  assert.equal(判.来源, '列表')
  assert.deepEqual(判.有新.map((x) => x.talker_uid), [170065200])
})

test('私信门槛：列表读到了但没人有未读 → 不跑（不因为汇总乱报而白跑）', async () => {
  const { 私信有新 } = await import('../lib/watch.mjs')
  const 判 = 私信有新({ chat: 3 }, [{ talker_uid: 1, unread: 0 }])
  assert.equal(判.有私信, false)
})

test('私信门槛：列表读不到（null）→ 退回看汇总 chat', async () => {
  const { 私信有新 } = await import('../lib/watch.mjs')
  assert.equal(私信有新({ chat: 2 }, null).有私信, true)
  assert.equal(私信有新({ chat: 0 }, undefined).有私信, false)
  assert.equal(私信有新(null, null).有私信, false)
})

test('私信门槛：一次最多挑 3 个会话去读内容', async () => {
  const { pickUnreadSessions } = await import('../lib/watch.mjs')
  const 会话们 = Array.from({ length: 8 }, (_, i) => ({ talker_uid: i + 1, unread: 1 }))
  assert.equal(pickUnreadSessions(会话们).length, 3)
  assert.equal(pickUnreadSessions([]).length, 0)
  assert.equal(pickUnreadSessions(null).length, 0)
})
