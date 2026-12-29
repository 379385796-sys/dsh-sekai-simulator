import { randomUUID } from 'node:crypto'
import { RULE_INTEGRITY_CODE } from './rule-pack.js'
import { admissionDeniedStream } from './request-admission.js'

export {
  compatibleRulePack, loadRulePack, loadWorldAddendum, WORLD_ADDENDUM_POLICY, requireValidRules, ruleIntegrityPolicy, rulePolicyInfo, ruleRefusal, ruleRequestRefusal, RULE_INTEGRITY_CODE,
} from './rule-pack.js'

// Keep only the latest original exception per service for local debugger inspection.
const lastExceptions = new WeakMap()

export function lastRuleIntegrityException(service) {
  return lastExceptions.get(service)
}

export function installRuleIntegrityBoundary(ctx, service) {
  ctx.on('llm/stream', (options, next) => {
    let failure
    try {
      failure = service.ruleRefusalForRequest(options)
    } catch (error) {
      const diagnosticId = randomUUID()
      lastExceptions.set(service, { diagnosticId, error })
      return admissionDeniedStream({
        refusal: {
          code: RULE_INTEGRITY_CODE,
          reason: `SEKAI 规则完整性检查内部异常，已拒绝请求。诊断 ID ${diagnosticId}`,
        },
      }, { problem: 'internal', diagnosticId })
    }
    if (failure) return admissionDeniedStream({ refusal: failure }, failure.publicDetail)
    return next()
  }, { global: true })
}

