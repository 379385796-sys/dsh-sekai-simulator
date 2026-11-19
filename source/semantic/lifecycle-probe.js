/**
 * 宿主生命周期探针（只读）。
 *
 * 目的：在改动调度之前，先确认这个插件上下文实际能收到哪些宿主事件，
 * 以及事件对象长什么样。日志只写文件，不参与任何事实/认知判断。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function installLifecycleProbe(ctx, label = 'roleplay-lab') {
  const file = process.env.SEKAI_LIFECYCLE_LOG
  if (!file) return () => {}
  try { mkdirSync(dirname(file), { recursive: true }) } catch {}
  const write = (kind, payload) => {
    try { appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), source: label, kind, ...payload })}\n`) } catch {}
  }
  const offs = []
  write('installed', { services: ['sessions', 'agents', 'sessionProjections', 'webServer'].filter(name => { try { return Boolean(ctx.get(name)) } catch { return false } }) })
  offs.push(ctx.on('session/event', (session, event) => {
    write('session/event', {
      sessionId: String(session?.id ?? ''),
      type: event?.type ?? null,
      seq: event?.seq ?? null,
      turn: event?.data?.turn ?? null,
      reason: event?.data?.reason?.kind ?? null,
      messageId: event?.data?.message?.id ?? event?.data?.id ?? null,
      // 只对入账需要的两类事件保留载荷形状，便于判断能否自动入账。
      shape: ['assistant/message', 'user/message'].includes(event?.type)
        ? { dataKeys: Object.keys(event?.data ?? {}), messageKeys: Object.keys(event?.data?.message ?? {}), role: event?.data?.message?.role ?? null, textChars: typeof event?.data?.message?.content === 'string' ? event.data.message.content.length : (event?.data?.message?.content ?? []).length, sourceKind: event?.data?.message?.source?.kind ?? null, turnEndSeq: null }
        : undefined,
    })
  }))
  offs.push(ctx.on('agent/status', payload => write('agent/status', { agentId: String(payload?.agent?.id ?? ''), status: payload?.status ?? null })))
  offs.push(ctx.on('agent/created', payload => write('agent/created', { agentId: String(payload?.agent?.id ?? '') })))
  offs.push(ctx.on('agent/disposed', payload => write('agent/disposed', { agentId: String(payload?.agent?.id ?? '') })))
  offs.push(ctx.on('agent/turn-stopping', payload => write('agent/turn-stopping', { agentId: String(payload?.agent?.id ?? ''), turn: payload?.turn ?? null })))
  return () => { for (const off of offs) { try { off?.() } catch {} } }
}
