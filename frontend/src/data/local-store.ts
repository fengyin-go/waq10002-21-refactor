import { MODULES } from './modules'
import { SEED_ROWS } from './seed'
import type { EntryRow, Receipt } from './types'

// 本地持久化：各模块分开存放（pipeline-patrol:entries:<模块>）。
// 写某个模块时只序列化它自己的记录，体量大的历史模块（如几千条巡检路线）
// 不会拖慢其它模块的登记与办理。旧版整体键 pipeline-patrol:entries 仍会被
// 读取（只读迁移，不删不改），刷新、关掉再打开数据都还在。
const LEGACY_STORAGE_KEY = 'pipeline-patrol:entries'
const STORAGE_PREFIX = 'pipeline-patrol:entries:'
const RECEIPTS_STORAGE_KEY = 'pipeline-patrol:receipts'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function hasStorage(): boolean {
  return typeof window !== 'undefined' && !!window.localStorage
}

// 行键规范化：只补发行键（uid），不碰任何业务字段与办理状态。
// 返回是否有行被补发了行键。
function normalizeRows(rows: EntryRow[]): boolean {
  let changed = false
  const seen = new Set<string>()
  let maxSeq = 0
  for (const row of rows) {
    const match = /^u(\d+)$/.exec(typeof row.uid === 'string' ? row.uid : '')
    if (match) maxSeq = Math.max(maxSeq, Number(match[1]))
  }
  for (const row of rows) {
    const uid = typeof row.uid === 'string' ? row.uid : ''
    if (uid && !seen.has(uid)) {
      seen.add(uid)
      continue
    }
    row.uid = `u${++maxSeq}`
    seen.add(row.uid)
    changed = true
  }
  return changed
}

const moduleCache = new Map<string, EntryRow[]>()
let legacyCache: Record<string, EntryRow[]> | null | undefined

// 旧版整体键只解析一次并缓存，之后各模块读取都走缓存，
// 不会在办理动作里反复解析大体积历史数据。
function readLegacy(): Record<string, EntryRow[]> | null {
  if (legacyCache !== undefined) return legacyCache
  legacyCache = null
  if (hasStorage()) {
    const raw = window.localStorage.getItem(LEGACY_STORAGE_KEY)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
        if (parsed && typeof parsed === 'object') legacyCache = parsed
      } catch {
        legacyCache = null
      }
    }
  }
  return legacyCache
}

function persistRows(key: string, rows: EntryRow[]): void {
  if (hasStorage()) {
    window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(rows))
  }
}

export function listRows(key: string): EntryRow[] {
  const cached = moduleCache.get(key)
  if (cached) return cached
  let rows: EntryRow[] | null = null
  let hadOwnKey = false
  if (hasStorage()) {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as EntryRow[]
        if (Array.isArray(parsed)) {
          rows = parsed
          hadOwnKey = true
        }
      } catch {
        rows = null
      }
    }
    if (!rows) {
      const legacy = readLegacy()
      if (legacy && Array.isArray(legacy[key])) {
        rows = clone(legacy[key])
      }
    }
  }
  if (!rows) rows = clone(SEED_ROWS[key] ?? [])
  const changed = normalizeRows(rows)
  moduleCache.set(key, rows)
  // 首次读到旧档/示例数据时补发行键并落到模块自己的键上；
  // 只补行键，已有下达状态等办理结果一律不动。
  if (changed || !hadOwnKey) persistRows(key, rows)
  return rows
}

export function allRows(): Record<string, EntryRow[]> {
  const out: Record<string, EntryRow[]> = {}
  for (const meta of MODULES) out[meta.key] = listRows(meta.key)
  return out
}

export function saveRows(key: string, rows: EntryRow[]): void {
  normalizeRows(rows)
  moduleCache.set(key, rows)
  persistRows(key, rows)
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  normalizeRows(rows)
  moduleCache.set(key, rows)
  persistRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_PREFIX
}

// —— 办理回执：独立小键存放，只增不改，体量与业务记录无关。 ——
let receiptsCache: Receipt[] | null = null
let receiptSeq = 0

function loadReceipts(): Receipt[] {
  if (receiptsCache) return receiptsCache
  let rows: Receipt[] = []
  if (hasStorage()) {
    const raw = window.localStorage.getItem(RECEIPTS_STORAGE_KEY)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Receipt[]
        if (Array.isArray(parsed)) rows = parsed
      } catch {
        rows = []
      }
    }
  }
  receiptsCache = rows
  for (const item of rows) {
    const match = /^rc(\d+)$/.exec(item.id)
    if (match) receiptSeq = Math.max(receiptSeq, Number(match[1]))
  }
  return rows
}

export function listReceiptRows(moduleKey?: string): Receipt[] {
  const rows = loadReceipts()
  return moduleKey ? rows.filter((row) => row.module === moduleKey) : [...rows]
}

export function appendReceiptRow(input: Omit<Receipt, 'id' | 'at'> & { at?: string }): Receipt {
  const rows = loadReceipts()
  const receipt: Receipt = {
    ...input,
    id: `rc${++receiptSeq}`,
    at: input.at ?? new Date().toISOString(),
  }
  rows.push(receipt)
  if (rows.length > 1000) rows.splice(0, rows.length - 1000)
  if (hasStorage()) {
    window.localStorage.setItem(RECEIPTS_STORAGE_KEY, JSON.stringify(rows))
  }
  return receipt
}

/** 测试用：清空内存缓存（不动 localStorage）。 */
export function clearRowsCache(): void {
  moduleCache.clear()
  legacyCache = undefined
  receiptsCache = null
  receiptSeq = 0
}
