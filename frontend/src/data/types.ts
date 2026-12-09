/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  // 登记键：历史档案里可能混着超出 Number 安全范围的键，统一按字符串比较，
  // 安全范围内仍用 number，超出时用字符串保存，保证不丢精度、不撞键。
  id: number | string
  // 行键：模块内唯一的办理引用。登记键可能因历史精度问题重复，
  // 行键保证经办人点哪一行就办哪一行。
  uid?: string
  status: string
  pending: boolean
  abnormal: boolean
  [field: string]: string | number | boolean | undefined
}

export type HoldRule = {
  action: string
  source: string
  match_field: string
  // 源记录上参与核对的字段（依次比对当前记录的 match_field 值）
  source_fields?: string[]
  // 源记录上允许被包含匹配的字段（如维修内容里写明隐患登记编号）
  contains_fields?: string[]
  source_status: string
  message: string
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: HoldRule | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
}

/** 办理回执：每次登记、动作流转（含被拦下的）都留一条，供事后回查。 */
export type Receipt = {
  id: string
  module: string
  rowUid: string
  rowId: string
  biz: string
  action: string
  ok: boolean
  status: string
  message: string
  basis: string
  at: string
}

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}
