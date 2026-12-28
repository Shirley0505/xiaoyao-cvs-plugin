import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import QrLogin from '../model/qrLogin.js'

const state = status => ({ retcode: 0, data: { status } })
const confirmed = {
  retcode: 0, data: {
    status: 'Confirmed', user_info: { aid: '123', mid: 'test' },
    tokens: [{ name: 'stoken', token: 'example' }]
  }
}

// 假时钟逐步推进，给每一轮查询留出异步返回的机会。全程不发真实消息、不读写账号。
function setup(t) {
  const oldLogger = globalThis.logger
  const warnings = []
  globalThis.logger = { mark() {}, warn: text => warnings.push(text) }
  t.after(() => { globalThis.logger = oldLogger })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 })
  const tick = async seconds => {
    for (let left = seconds; left > 0; left -= 5) {
      t.mock.timers.tick(Math.min(5, left) * 1000)
      await flush()
    }
  }
  async function issue(id, { user = 'openid-01', group = false, query = () => state('Created'), send, fail, exchange } = {}) {
    const recalls = [], messages = []
    let polls = 0
    const chat = type => ({ async recallMsg(value) {
      recalls.push([type, value])
      if (fail) throw Error('private error detail')
    } })
    const e = {
      user_id: user, isGroup: group, isPrivate: !group, message_id: 'command',
      group: chat('group'), friend: chat('friend'),
      async reply(text) {
        if (text === 'qr') return send ? send() : { message_id: id }
        messages.push(text)
        return { message_id: 'status' }
      }
    }
    const qr = new QrLogin(e, { async getData(type, data) {
      if (type === 'qrCodeLogin') return { data: { url: 'https://example.invalid/?ticket=test' } }
      if (type === 'bbsGetCookie') return exchange ? exchange() : { data: { cookie_token: 'ok' } }
      return query(++polls, data)
    } })
    const done = qr.login(async () => 'qr')
    await flush()
    return { recalls, messages, done, get polls() { return polls } }
  }
  return { issue, tick, warnings }
}

test('已扫待确认：119 秒保留，120 秒撤图，撤图后仍能确认且不会再撤', async t => {
  const { issue, tick } = setup(t)
  let success = false
  const a = await issue('image', { query: () => success ? confirmed : state('Scanned') })
  await tick(119)
  assert.deepEqual(a.recalls, [])
  await tick(1)
  assert.deepEqual(a.recalls, [['friend', 'image']])
  await tick(170)
  success = true
  await tick(5)
  assert.ok((await a.done).cookie)
  assert.equal(a.recalls.length, 1)
  assert.deepEqual(a.messages, ['二维码已扫描，请确认登录'])
})

test('撤图前跨群私聊重发：先撤旧码，停止旧轮询，新码提前确认立即撤回', async t => {
  const { issue, tick } = setup(t)
  const old = await issue(['text', 'image'], { group: true })
  await tick(25)
  const fresh = await issue('new', { query: () => confirmed })
  assert.equal(await old.done, false)
  assert.deepEqual(old.recalls, [['group', ['text', 'image']]])
  await tick(5)
  assert.ok((await fresh.done).cookie)
  await tick(310)
  assert.deepEqual(fresh.recalls, [['friend', 'new']])
  assert.equal(old.polls, 5)
  assert.deepEqual(old.messages, [])
  assert.deepEqual(fresh.messages, [])
})

test('撤图后第 4 分钟重发：新图重新计两分钟，确认重新计五分钟，旧超时静默', async t => {
  const { issue, tick } = setup(t)
  const old = await issue(11, { user: 123, query: () => state('Scanned') })
  await tick(240)
  const fresh = await issue(12, { user: '123' })
  assert.equal(await old.done, false)
  await tick(119)
  assert.deepEqual(fresh.recalls, [])
  await tick(1)
  assert.deepEqual(fresh.recalls, [['friend', 12]])
  await tick(179)
  assert.deepEqual(fresh.messages, [])
  await tick(1)
  assert.equal(await fresh.done, false)
  assert.match(fresh.messages[0], /超时/)
  assert.equal(old.recalls.length, 1)
  assert.equal(old.messages.length, 1)
})

test('旧请求迟到的登录确认不绑定，不干扰另一个用户和新会话', async t => {
  const { issue, tick } = setup(t)
  let resolve, signal
  const a = await issue('a', { query: (_, data) => { signal = data.signal; return new Promise(ok => { resolve = ok }) } })
  const other = await issue('b', { user: 'openid-02', query: () => state('Scanned') })
  await tick(5)
  const fresh = await issue('c', { query: () => confirmed })
  assert.equal(signal.aborted, true)
  resolve(confirmed)
  assert.equal(await a.done, false)
  assert.deepEqual(other.recalls, [])
  await tick(5)
  assert.ok((await fresh.done).cookie)
  await tick(290)
  assert.equal(await other.done, false)
  assert.deepEqual(other.recalls, [['friend', 'b']])
})

test('发图回执迟到也只撤旧图，不开旧轮询', async t => {
  const { issue, tick } = setup(t)
  let resolve
  const old = await issue('a', { send: () => new Promise(ok => { resolve = ok }) })
  const fresh = await issue('b', { query: () => confirmed })
  resolve({ message_id: 'late' })
  assert.equal(await old.done, false)
  assert.equal(old.polls, 0)
  assert.deepEqual(old.recalls, [['friend', 'late']])
  await tick(5)
  assert.ok((await fresh.done).cookie)
})

test('换取凭证期间重发，旧结果不提交绑定', async t => {
  const { issue, tick } = setup(t)
  let resolve
  const old = await issue('a', { query: () => confirmed, exchange: () => new Promise(ok => { resolve = ok }) })
  await tick(5)
  const fresh = await issue('b', { query: () => confirmed })
  resolve({ data: { cookie_token: 'old' } })
  assert.equal(await old.done, false)
  await tick(5)
  assert.ok((await fresh.done).cookie)
})

test('米游社 -3501：2 分钟只撤图，停止查旧码，满 5 分钟只提示一次', async t => {
  const { issue, tick } = setup(t)
  const a = await issue(1, { query: n => {
    if (n === 1) throw Error('network')
    return n < 24 ? state('Created') : { retcode: -3501, data: null }
  } })
  await tick(119)
  assert.deepEqual(a.recalls, [])
  await tick(1)
  assert.deepEqual(a.recalls, [['friend', 1]])
  assert.deepEqual(a.messages, [])
  await tick(179)
  assert.equal(a.polls, 24)
  assert.deepEqual(a.messages, [])
  await tick(1)
  assert.equal(await a.done, false)
  await tick(300)
  assert.deepEqual(a.messages, ['二维码已失效，请重新发送【#扫码登录】'])
  assert.equal(a.recalls.length, 1)
})

test('撤图后收到 Expired 再换码：旧提醒取消，新码从发出起另计 5 分钟', async t => {
  const { issue, tick } = setup(t)
  const old = await issue(['qr-A'], { group: true, query: n => n < 25 ? state('Created') : state('Expired') })
  await tick(180)
  assert.equal(old.polls, 25)
  assert.deepEqual(old.recalls, [['group', ['qr-A']]])
  const fresh = await issue('qr-B')
  assert.equal(await old.done, false)
  await tick(120)
  assert.deepEqual(old.messages, [])
  assert.deepEqual(fresh.recalls, [['friend', 'qr-B']])
  await tick(179)
  assert.deepEqual(fresh.messages, [])
  await tick(1)
  assert.equal(await fresh.done, false)
  assert.deepEqual(fresh.messages, ['登录确认已超时，请重新发送【#扫码登录】'])
  assert.deepEqual(old.messages, [])
})

test('平台拒绝撤回不会阻断登录，也不透传错误详情', async t => {
  const { issue, tick, warnings } = setup(t)
  const a = await issue('qr', { fail: true, query: () => confirmed })
  await tick(5)
  assert.ok((await a.done).cookie)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings[0], /private error detail/)
})

test('QQBot 被动回复被拒绝时不补发、不误撤指令、不留冷却', async t => {
  const { issue, tick } = setup(t)
  const a = await issue('a', { send: () => ({ message_id: [], error: [{ code: 40034128 }] }) })
  assert.equal(await a.done, false)
  assert.equal(a.polls, 0)
  assert.deepEqual(a.recalls, [])
  assert.deepEqual(a.messages, [])
  const b = await issue('b', { query: () => confirmed })
  await tick(5)
  assert.ok((await b.done).cookie)
})
