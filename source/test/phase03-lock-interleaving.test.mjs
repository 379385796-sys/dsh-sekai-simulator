import assert from 'node:assert/strict'
import test from 'node:test'
import { RoleplayLabService } from '../index.js'

// HS-02：锁的重入身份必须属于仍然活跃的锁，而不是仅由 AsyncLocalStorage
// 的异步上下文决定。下面直接调用真实原型方法，避免启动完整宿主。
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const bindingLock = () => ({ bindingWrites: Promise.resolve() })
const storyLock = () => ({ pendingStoryWrites: new Map() })

test('HS-02 binding: a detached task created under the lock cannot bypass the next holder', async () => {
  const lock = bindingLock()
  const order = []
  let timerDone
  await RoleplayLabService.prototype.withBindingWrite.call(lock, async () => {
    order.push('outer-start')
    setTimeout(() => {
      timerDone = RoleplayLabService.prototype.withBindingWrite.call(lock, async () => {
        order.push('timer-start')
        await delay(25)
        order.push('timer-end')
      })
    }, 10)
    order.push('outer-end')
  })
  await RoleplayLabService.prototype.withBindingWrite.call(lock, async () => {
    order.push('second-start')
    await delay(60)
    order.push('second-end')
  })
  await timerDone
  assert.deepEqual(order, ['outer-start', 'outer-end', 'second-start', 'second-end', 'timer-start', 'timer-end'])
})

test('HS-02 binding: an unawaited reentrant write keeps the outer lock held until it finishes', async () => {
  const lock = bindingLock()
  const order = []
  let inner
  await RoleplayLabService.prototype.withBindingWrite.call(lock, async () => {
    order.push('outer-start')
    inner = RoleplayLabService.prototype.withBindingWrite.call(lock, async () => {
      await delay(40)
      order.push('inner-end')
    })
    order.push('outer-end')
  })
  order.push('outer-released')
  await inner
  assert.deepEqual(order, ['outer-start', 'outer-end', 'inner-end', 'outer-released'])
})

test('HS-02 story: detached task cannot bypass a later holder of the same story', async () => {
  const lock = storyLock()
  const order = []
  let timerDone
  await RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-a', async () => {
    order.push('outer-start')
    setTimeout(() => {
      timerDone = RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-a', async () => {
        order.push('timer-start')
        await delay(25)
        order.push('timer-end')
      })
    }, 10)
    order.push('outer-end')
  })
  await RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-a', async () => {
    order.push('second-start')
    await delay(60)
    order.push('second-end')
  })
  await timerDone
  assert.deepEqual(order, ['outer-start', 'outer-end', 'second-start', 'second-end', 'timer-start', 'timer-end'])
})

test('HS-02 story: same-story reentrancy and nested different-story locks stay ordered without deadlock', async () => {
  const lock = storyLock()
  const order = []
  await RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-a', async () => {
    order.push('a-start')
    await RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-a', async () => {
      order.push('a-inner')
    })
    await RoleplayLabService.prototype.withStoryWrite.call(lock, 'story-b', async () => {
      order.push('b-inner')
    })
    order.push('a-end')
  })
  assert.deepEqual(order, ['a-start', 'a-inner', 'b-inner', 'a-end'])
})
