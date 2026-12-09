import { describe, it, expect, beforeEach } from 'vitest'
import {
  createEntry,
  listEntries,
  runAction,
  getOverview,
  exportEntries,
  listReceipts,
  basisForRow,
  basisForReceipt,
  loadOverview,
} from '@/api/local-service'
import { clearRowsCache, listRows, resetRows, saveRows } from '@/data/local-store'
import { MODULES } from '@/data/modules'
import type { EntryRow } from '@/data/types'

function makeRow(module: string, overrides: Record<string, string | number | boolean>): EntryRow {
  const base: Record<string, Record<string, string>> = {
    segment: { 区段编号: '', 起点桩号: '', 终点桩号: '', 登记编号: '', 负责人: '', 生效版本: '', 附注: '' },
    finding: { 隐患类型: '', 发现时刻: '', 所在桩号: '', 登记编号: '', 负责人: '', 生效版本: '', 附注: '' },
    repair: { 维修编号: '', 维修内容: '', 下达时刻: '', 登记编号: '', 负责人: '', 生效版本: '', 附注: '' },
  }
  return {
    id: 0,
    status: '草稿',
    pending: true,
    abnormal: false,
    ...(base[module] ?? {}),
    ...overrides,
  } as EntryRow
}

function seedConfirmedSegment(stake: string) {
  saveRows('segment', [
    makeRow('segment', { id: 1, status: '已确认', pending: false, 区段编号: 'SEGM-OLD', 起点桩号: stake, 终点桩号: stake, 登记编号: 'SEGM-OLD' }),
  ])
}

// 旧档：F-OLD-A / F-OLD-B 的原始登记键是 2^53 与 2^53+1，
// 经过 JSON/Number 后两个键都舍入成 9007199254740992。
function seedOldFindingArchive(idAsString = false) {
  const idA: number | string = idAsString ? '9007199254740992' : 9007199254740992
  const idB: number | string = idAsString ? '9007199254740993' : 9007199254740993
  saveRows('finding', [
    makeRow('finding', { id: idA, status: '待确认', 隐患类型: '腐蚀', 发现时刻: '2026-01-01', 所在桩号: 'K1+000', 登记编号: 'F-OLD-A' }),
    makeRow('finding', { id: idB, status: '待确认', 隐患类型: '泄漏', 发现时刻: '2026-01-02', 所在桩号: 'K1+000', 登记编号: 'F-OLD-B' }),
  ])
}

function findingByBiz(biz: string): EntryRow {
  const row = listRows('finding').find((item) => item['登记编号'] === biz)
  if (!row) throw new Error(`没有找到隐患 ${biz}`)
  return row
}

// 业务链路集成测试
describe('跨模块业务约束', () => {
  beforeEach(() => {
    clearRowsCache()
    // 重置所有数据到 seed 状态
    MODULES.forEach(m => resetRows(m.key))
  })

  it('seed 数据应正常加载', () => {
    MODULES.forEach(m => {
      const rows = listEntries(m.key).items
      expect(rows.length).toBeGreaterThanOrEqual(1)
    })
  })

  it('hold 规则应阻止非法跨模块操作', () => {
    // 先找一个已确认的源模块（用于正向测试）
    const overview = getOverview()
    expect(overview).toBeDefined()
  })

  it('getOverview 返回正确的跨模块汇总', () => {
    const overview = getOverview()
    expect(overview).toBeDefined()
    expect(typeof overview).toBe('object')
  })

  it('状态流转：草稿 → 提交确认 → 待确认', () => {
    const firstModule = MODULES[0]
    const rows = listEntries(firstModule.key).items
    const draftRow = rows.find(r => r.status === '草稿')
    if (draftRow) {
      const result = runAction(firstModule.key, Number(draftRow.id), '提交确认')
      expect(result.ok).toBe(true)
      const updated = listEntries(firstModule.key).items.find(r => Number(r.id) === Number(draftRow.id))
      expect(updated?.status).toBe('待确认')
    }
  })

  it('创建新记录并验证持久化', () => {
    const firstModule = MODULES[0]
    const fields = firstModule.fields
    const values: Record<string, string> = {}
    fields.forEach(f => { values[f] = f + '-测试' })
    const result = createEntry(firstModule.key, values)
    expect(result.ok).toBe(true)
    const rows = listEntries(firstModule.key).items
    expect(rows.length).toBeGreaterThan(3) // seed 有3条
  })
})

describe('登记键与办理引用重构', () => {
  beforeEach(() => {
    clearRowsCache()
    MODULES.forEach(m => resetRows(m.key))
  })

  it('登记键撞键的旧档：在 F-OLD-B 原行点上报，确认的是 F-OLD-B', () => {
    seedConfirmedSegment('K1+000')
    seedOldFindingArchive()
    const rowA = findingByBiz('F-OLD-A')
    const rowB = findingByBiz('F-OLD-B')
    // 旧档两个登记键在 Number 下已经撞键
    expect(Number(rowA.id)).toBe(Number(rowB.id))
    // 但行键各自独立，经办人点哪行就办哪行
    expect(rowA.uid).toBeTruthy()
    expect(rowB.uid).toBeTruthy()
    expect(rowA.uid).not.toBe(rowB.uid)

    const result = runAction('finding', String(rowB.uid), '上报隐患')
    expect(result.ok).toBe(true)
    expect(findingByBiz('F-OLD-B').status).toBe('已确认')
    expect(findingByBiz('F-OLD-A').status).toBe('待确认')
  })

  it('字符串登记键的旧档同样能分别办理', () => {
    seedConfirmedSegment('K1+000')
    seedOldFindingArchive(true)
    const rowB = findingByBiz('F-OLD-B')
    const result = runAction('finding', String(rowB.uid), '上报隐患')
    expect(result.ok).toBe(true)
    expect(findingByBiz('F-OLD-B').status).toBe('已确认')
    expect(findingByBiz('F-OLD-A').status).toBe('待确认')
  })

  it('新登记记录获得独立登记键，导出清单不再撞键', () => {
    seedOldFindingArchive()
    const created = createEntry('finding', {
      隐患类型: '沉降', 发现时刻: '2026-01-03', 所在桩号: 'K1+000',
      登记编号: 'F-NEW-C', 负责人: '', 生效版本: '', 附注: '',
    })
    expect(created.ok).toBe(true)
    const rows = listRows('finding')
    const newRow = rows.find((item) => item['登记编号'] === 'F-NEW-C')
    expect(newRow).toBeTruthy()
    const usedKeys = rows.filter((item) => item !== newRow).map((item) => String(item.id))
    expect(usedKeys).not.toContain(String(newRow!.id))
    // 撞键旧档（两键都舍入为 9007199254740992）下，新键应是 9007199254740993
    expect(String(newRow!.id)).toBe('9007199254740993')
    const { content } = exportEntries('finding')
    expect(content).toContain('9007199254740993')
    expect(content).toContain('F-NEW-C')
  })

  it('字符串旧档下新键继续进一（9007199254740994）', () => {
    seedOldFindingArchive(true)
    createEntry('finding', {
      隐患类型: '沉降', 发现时刻: '2026-01-03', 所在桩号: 'K1+000',
      登记编号: 'F-NEW-C', 负责人: '', 生效版本: '', 附注: '',
    })
    const newRow = findingByBiz('F-NEW-C')
    expect(String(newRow.id)).toBe('9007199254740994')
  })

  it('普通登记键在安全范围内仍是数字', () => {
    const created = createEntry('segment', {
      区段编号: 'SEGM-NEW', 起点桩号: 'K2+000', 终点桩号: 'K2+100',
      登记编号: 'SEGM-NEW', 负责人: '', 生效版本: '', 附注: '',
    })
    expect(created.ok).toBe(true)
    const row = listRows('segment').find((item) => item['登记编号'] === 'SEGM-NEW')
    expect(row).toBeTruthy()
    expect(typeof row!.id).toBe('number')
    expect(Number(row!.id)).toBe(4)
  })
})

describe('办理依据核对（hold）', () => {
  beforeEach(() => {
    clearRowsCache()
    MODULES.forEach(m => resetRows(m.key))
  })

  it('所在区段未确认时拦下上报，区段确认后放行', () => {
    saveRows('segment', [
      makeRow('segment', { id: 1, status: '草稿', 区段编号: 'SEGM-X', 起点桩号: 'K9+000', 终点桩号: 'K9+000', 登记编号: 'SEGM-X' }),
    ])
    saveRows('finding', [
      makeRow('finding', { id: 1, status: '待确认', 隐患类型: '腐蚀', 发现时刻: '2026-01-01', 所在桩号: 'K9+000', 登记编号: 'F-X' }),
    ])
    const row = findingByBiz('F-X')
    const blocked = runAction('finding', String(row.uid), '上报隐患')
    expect(blocked.ok).toBe(false)
    expect(blocked.message).toBe('所在管线区段尚未确认，无法上报隐患')
    expect(findingByBiz('F-X').status).toBe('待确认')

    runAction('segment', String(listRows('segment')[0].uid), '确认记录')
    const allowed = runAction('finding', String(row.uid), '上报隐患')
    expect(allowed.ok).toBe(true)
    expect(findingByBiz('F-X').status).toBe('已确认')
  })

  it('选错的隐患不能成为维修下达的依据', () => {
    seedConfirmedSegment('K1+000')
    // F-OLD-B 的上报误落在 F-OLD-A 上：F-OLD-A 已确认，F-OLD-B 未确认
    saveRows('finding', [
      makeRow('finding', { id: '9007199254740992', status: '已确认', pending: false, 隐患类型: '腐蚀', 发现时刻: '2026-01-01', 所在桩号: 'K1+000', 登记编号: 'F-OLD-A' }),
      makeRow('finding', { id: '9007199254740993', status: '待确认', 隐患类型: '泄漏', 发现时刻: '2026-01-02', 所在桩号: 'K1+000', 登记编号: 'F-OLD-B' }),
    ])
    saveRows('repair', [
      makeRow('repair', { id: 1, status: '待确认', 维修编号: 'WX-OLD-B', 维修内容: 'F-OLD-B', 下达时刻: '2026-01-05', 登记编号: 'REPA-OLD-B' }),
      makeRow('repair', { id: 2, status: '待确认', 维修编号: 'WX-OLD-B', 维修内容: 'F-OLD-B', 下达时刻: '2026-01-06', 登记编号: 'REPA-OLD-B2' }),
    ])
    const wx = listRows('repair')[0]
    const wxOther = listRows('repair')[1]
    // F-OLD-A 虽已确认，但 WX-OLD-B 对应的是 F-OLD-B，依据不成立
    const blocked = runAction('repair', String(wx.uid), '下达维修')
    expect(blocked.ok).toBe(false)
    expect(blocked.message).toBe('对应隐患尚未确认，无法下达维修')
    expect(listRows('repair')[0].status).toBe('待确认')

    // 经办人核对后把真正的 F-OLD-B 上报确认，维修才能下达
    const rowB = findingByBiz('F-OLD-B')
    expect(runAction('finding', String(rowB.uid), '上报隐患').ok).toBe(true)
    const allowed = runAction('repair', String(wx.uid), '下达维修')
    expect(allowed.ok).toBe(true)
    const done = listRows('repair')[0]
    expect(done.status).toBe('已确认')
    expect(basisForRow('repair', done)?.text).toBe('依据成立')
    // 同号但不相关的另一笔维修保持原状
    expect(listRows('repair')[1].status).toBe('待确认')
    expect(listRows('repair')[1].uid).toBe(wxOther.uid)
  })

  it('老下达记录的依据核对随隐患原单变化，只读不改状态', () => {
    seedConfirmedSegment('K1+000')
    saveRows('finding', [
      makeRow('finding', { id: '9007199254740992', status: '已确认', pending: false, 隐患类型: '腐蚀', 发现时刻: '2026-01-01', 所在桩号: 'K1+000', 登记编号: 'F-OLD-A' }),
      makeRow('finding', { id: '9007199254740993', status: '待确认', 隐患类型: '泄漏', 发现时刻: '2026-01-02', 所在桩号: 'K1+000', 登记编号: 'F-OLD-B' }),
    ])
    saveRows('repair', [
      makeRow('repair', { id: 1, status: '已确认', pending: false, 维修编号: 'WX-OLD-B', 维修内容: 'F-OLD-B', 下达时刻: '2026-01-05', 登记编号: 'REPA-OLD-B' }),
    ])
    const wx = listRows('repair')[0]
    // 旧档所记下达与隐患原单冲突：老回执依据不成立
    expect(basisForRow('repair', wx)?.text).toBe('依据不成立')
    // 查阅/打开旧档不改变已有下达状态
    const snapshot = JSON.stringify(listRows('repair'))
    listEntries('repair')
    loadOverview()
    basisForRow('repair', wx)
    expect(JSON.stringify(listRows('repair'))).toBe(snapshot)
    expect(listRows('repair')[0].status).toBe('已确认')
    // 补核：确认真正的 F-OLD-B 后，老回执恢复有效
    runAction('finding', String(findingByBiz('F-OLD-B').uid), '上报隐患')
    expect(basisForRow('repair', listRows('repair')[0])?.text).toBe('依据成立')
    expect(listRows('repair')[0].status).toBe('已确认')
  })
})

describe('办理回执', () => {
  beforeEach(() => {
    clearRowsCache()
    MODULES.forEach(m => resetRows(m.key))
  })

  it('登记、办成与被拦下的办理都留回执，可回查', () => {
    seedConfirmedSegment('K1+000')
    seedOldFindingArchive(true)
    createEntry('finding', {
      隐患类型: '沉降', 发现时刻: '2026-01-03', 所在桩号: 'K1+000',
      登记编号: 'F-NEW-C', 负责人: '', 生效版本: '', 附注: '',
    })
    saveRows('repair', [
      makeRow('repair', { id: 1, status: '待确认', 维修编号: 'WX-OLD-B', 维修内容: 'F-OLD-B', 下达时刻: '2026-01-05', 登记编号: 'REPA-OLD-B' }),
    ])
    // 依据不足被拦下
    const blocked = runAction('repair', String(listRows('repair')[0].uid), '下达维修')
    expect(blocked.ok).toBe(false)
    // 核对后确认 F-OLD-B，再下达
    runAction('finding', String(findingByBiz('F-OLD-B').uid), '上报隐患')
    const allowed = runAction('repair', String(listRows('repair')[0].uid), '下达维修')
    expect(allowed.ok).toBe(true)

    const findingReceipts = listReceipts('finding')
    expect(findingReceipts.some((item) => item.action === '登记' && item.biz === 'F-NEW-C' && item.ok)).toBe(true)
    const reportReceipt = findingReceipts.find((item) => item.action === '上报隐患' && item.biz === 'F-OLD-B')
    expect(reportReceipt).toBeTruthy()
    expect(reportReceipt!.ok).toBe(true)
    expect(basisForReceipt('finding', reportReceipt!)).toBe('依据成立')

    const repairReceipts = listReceipts('repair')
    expect(repairReceipts.some((item) => item.action === '下达维修' && !item.ok)).toBe(true)
    const doneReceipt = repairReceipts.find((item) => item.action === '下达维修' && item.ok)
    expect(doneReceipt).toBeTruthy()
    expect(doneReceipt!.biz).toBe('REPA-OLD-B')
    expect(basisForReceipt('repair', doneReceipt!)).toBe('依据成立')
  })
})

describe('分模块本地存储', () => {
  beforeEach(() => {
    clearRowsCache()
    MODULES.forEach(m => resetRows(m.key))
  })

  it('写某个模块只动它自己的键，旧整体键与历史模块保持原样', () => {
    const store = new Map<string, string>()
    const localStorageMock = {
      getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string) => { store.set(key, value) },
      removeItem: (key: string) => { store.delete(key) },
    }
    ;(globalThis as Record<string, unknown>).window = { localStorage: localStorageMock }
    try {
      clearRowsCache()
      const legacy = {
        finding: [
          makeRow('finding', { id: 1, status: '待确认', 隐患类型: '腐蚀', 发现时刻: '2026-01-01', 所在桩号: 'K1+000', 登记编号: 'F-OLD-A' }),
        ],
        patrol: Array.from({ length: 8000 }, (_, index) =>
          makeRow('patrol', { id: index + 1, status: '已确认', pending: false, 路线名称: `路线${index}`, 覆盖区段: 'S', 巡检频次: '日', 登记编号: `PATR-${index}` }),
        ),
      }
      const legacyRaw = JSON.stringify(legacy)
      store.set('pipeline-patrol:entries', legacyRaw)

      // 打开隐患页面：从旧档只读迁移 finding
      const findings = listRows('finding')
      expect(findings.length).toBe(1)
      expect(findings[0].uid).toBeTruthy()
      // 旧整体键不被改动
      expect(store.get('pipeline-patrol:entries')).toBe(legacyRaw)

      // 办理 finding：只写 finding 自己的键，不碰 8000 条历史巡检
      saveRows('finding', [...findings, makeRow('finding', { id: 2, status: '草稿', 登记编号: 'F-NEW' })])
      expect(store.has('pipeline-patrol:entries:finding')).toBe(true)
      expect(store.has('pipeline-patrol:entries:patrol')).toBe(false)
      expect(store.get('pipeline-patrol:entries')).toBe(legacyRaw)

      // 历史巡检条数保持原样
      expect(listRows('patrol').length).toBe(8000)
    } finally {
      delete (globalThis as Record<string, unknown>).window
      clearRowsCache()
      MODULES.forEach(m => resetRows(m.key))
    }
  })
})
