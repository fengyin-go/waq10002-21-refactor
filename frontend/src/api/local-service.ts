import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, appendReceiptRow, listReceiptRows, listRows, resetRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow, HoldRule, ModuleMeta, OverviewResult, PageResult, Receipt } from '@/data/types'
import { domainFor } from '@/domain'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

// 登记键：历史档案里可能混着超出 Number 安全范围的键（如 2^53 及以上），
// 直接用 number 取最大再 +1 会舍入回已占用的键。这里按十进制字符串用 BigInt
// 取最大再进一，安全范围内仍用 number，超出时用字符串，保证新键独立不撞键。
function nextRegistrationKey(rows: EntryRow[]): number | string {
  let max = 0n
  for (const row of rows) {
    const raw = String(row.id ?? '').trim()
    if (/^\d+$/.test(raw)) {
      const value = BigInt(raw)
      if (value > max) max = value
    }
  }
  const next = max + 1n
  return next <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(next) : next.toString()
}

function nextRowUid(rows: EntryRow[]): string {
  let maxSeq = 0
  for (const row of rows) {
    const match = /^u(\d+)$/.exec(typeof row.uid === 'string' ? row.uid : '')
    if (match) maxSeq = Math.max(maxSeq, Number(match[1]))
  }
  return `u${maxSeq + 1}`
}

function recordReceipt(
  meta: ModuleMeta,
  row: EntryRow,
  action: string,
  ok: boolean,
  status: string,
  message: string,
  basis = '',
): void {
  appendReceiptRow({
    module: meta.key,
    rowUid: String(row.uid ?? ''),
    rowId: String(row.id ?? ''),
    biz: String(row['登记编号'] ?? ''),
    action,
    ok,
    status,
    message,
    basis,
  })
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const entry: EntryRow = {
    id: nextRegistrationKey(rows),
    uid: nextRowUid(rows),
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  const message = `${meta.entity}已登记`
  recordReceipt(meta, entry, '登记', true, String(entry.status), message)
  return { ok: true, message }
}

type HoldVerdict = { ok: boolean; basis: string }

// 核对办理依据：当前记录的 match_field 值，必须能在源模块里找到一条
// 处于 source_status 的记录，其任一 source_fields 字段与之相等
// （contains_fields 允许「维修内容包含隐患登记编号」这类写法）。
function evaluateHold(hold: HoldRule, row: EntryRow): HoldVerdict {
  const link = String(row[hold.match_field] ?? '').trim()
  if (!link) return { ok: false, basis: '' }
  const sourceMeta = moduleMeta(hold.source)
  const fields = hold.source_fields && hold.source_fields.length ? hold.source_fields : [hold.match_field]
  const containsFields = hold.contains_fields ?? []
  for (const source of listRows(hold.source)) {
    if (source.status !== hold.source_status) continue
    for (const field of fields) {
      const value = String(source[field] ?? '').trim()
      if (value && value === link) {
        return { ok: true, basis: `${sourceMeta.entity}「${String(source['登记编号'] ?? value)}」${hold.source_status}` }
      }
    }
    for (const field of containsFields) {
      const value = String(source[field] ?? '').trim()
      if (value.length >= 4 && link.includes(value)) {
        return { ok: true, basis: `${sourceMeta.entity}「${String(source['登记编号'] ?? value)}」${hold.source_status}` }
      }
    }
  }
  return { ok: false, basis: '' }
}

export function runAction(key: string, ref: number | string, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const needle = String(ref)
  // 优先按行键（uid）定位：登记键重复的旧档也能各办各行；
  // 兼容旧调用方按登记键定位（重复时命中第一行）。
  let index = needle ? rows.findIndex((row) => typeof row.uid === 'string' && row.uid === needle) : -1
  if (index < 0) index = rows.findIndex((row) => String(row.id) === needle)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${needle} 的${meta.entity}` }
  }
  const hold = meta.hold
  let basis = ''
  if (hold && action === hold.action) {
    const verdict = evaluateHold(hold, rows[index])
    if (!verdict.ok) {
      recordReceipt(meta, rows[index], action, false, String(rows[index].status), hold.message)
      return { ok: false, message: hold.message }
    }
    basis = verdict.basis
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  const message = `${meta.entity}已${action}，当前状态「${target}」`
  recordReceipt(meta, updated, action, true, target, message, basis)
  return { ok: true, message }
}

// 行级依据核对：有 hold 的模块里，处于办结状态的记录是否仍被确切依据支撑。
// 只读计算，不改变任何记录状态。
export function basisForRow(key: string, row: EntryRow): { ok: boolean; text: string } | null {
  const meta = moduleMeta(key)
  const hold = meta.hold
  if (!hold) return null
  if (row.status !== meta.actionTargets[hold.action]) return null
  const verdict = evaluateHold(hold, row)
  return { ok: verdict.ok, text: verdict.ok ? '依据成立' : '依据不成立' }
}

export function listReceipts(key: string): Receipt[] {
  return listReceiptRows(key)
}

// 回执级依据核对：按当前数据重新核对这条回执对应记录的依据是否仍成立，
// 让经办人看出老回执对后续办理是否仍有效。只读，不改状态。
export function basisForReceipt(key: string, receipt: Receipt): string {
  const meta = moduleMeta(key)
  const hold = meta.hold
  if (!hold || receipt.action !== hold.action) return '—'
  const row = listRows(key).find((item) => typeof item.uid === 'string' && item.uid === receipt.rowUid)
  if (!row) return '—'
  return evaluateHold(hold, row).ok ? '依据成立' : '依据不成立'
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}


export function getOverview() {
  const all = allRows()
  const segments = all['segment'] || []
  const findings = all['finding'] || []
  const repairs = all['repair'] || []
  const pendingFindings = findings.filter(f => f.pending).length
  const pendingRepairs = repairs.filter(r => r.pending).length
  return {
    totalSegments: segments.length,
    confirmedSegments: segments.filter(s => s.status === '已确认').length,
    pendingFindings,
    pendingRepairs,
  }
}
