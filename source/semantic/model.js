/**
 * 语义辅助模型适配说明。
 *
 * Stage 1 R2 起，后台语义辅助不再内置任何第三方 OpenAI 兼容 endpoint 或固定模型名，
 * 也不再读取隐藏的 API Key 环境变量。所有额外模型调用统一通过 RoleplayLabService
 * 的宿主 `completeText`（复用 DSH 已配置 Provider/模型）执行，且默认关闭、
 * 必须由作者显式启用。
 */
export const SEMANTIC_MODEL_MODE = 'host-model'
export const SEMANTIC_EXTERNAL_ENDPOINT_ENABLED = false
