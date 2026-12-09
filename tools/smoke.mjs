import puppeteer from 'puppeteer-core'

const BASE = 'http://127.0.0.1:5173'
const CHROMIUM = '/usr/bin/chromium'

function findingRow(id, biz, status, type) {
  return { id, status, pending: status !== '已确认', abnormal: false,
    隐患类型: type, 发现时刻: '2026-01-0' + (type === '腐蚀' ? '1' : '2'), 所在桩号: 'K1+000',
    登记编号: biz, 负责人: '张三', 生效版本: 'v1', 附注: '' }
}
function segmentRow() {
  return { id: 1, status: '已确认', pending: false, abnormal: false,
    区段编号: 'SEGM-OLD', 起点桩号: 'K1+000', 终点桩号: 'K1+000',
    登记编号: 'SEGM-OLD', 负责人: '李四', 生效版本: 'v1', 附注: '' }
}
function patrolRows(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1, status: '已确认', pending: false, abnormal: false,
    路线名称: `历史路线${i}`, 覆盖区段: `区段${i}`, 巡检频次: '日巡',
    登记编号: `PATR-${String(i).padStart(4, '0')}`, 负责人: '王五', 生效版本: 'v1', 附注: '',
  }))
}
function repairRow(id, wx, biz, status) {
  return { id, status, pending: status !== '已确认', abnormal: false,
    维修编号: wx, 维修内容: 'F-OLD-B', 下达时刻: '2026-01-05',
    登记编号: biz, 负责人: '赵六', 生效版本: 'v1', 附注: '' }
}

// 旧档：F-OLD-A 登记键 2^53、F-OLD-B 登记键 2^53+1（JSON 文本原样写入，
// 浏览器 JSON.parse 后两键都舍入成 9007199254740992，还原历史撞键现场）。
function archiveJson(extra = {}) {
  const archive = {
    segment: [segmentRow()],
    finding: [findingRow(9007199254740992, 'F-OLD-A', '待确认', '腐蚀'), findingRow('__ID_B__', 'F-OLD-B', '待确认', '泄漏')],
    patrol: patrolRows(8000),
    ...extra,
  }
  return JSON.stringify(archive).replace('"__ID_B__"', '9007199254740993')
}

async function newPage(browser, json) {
  // 每份试验档用独立浏览器上下文，localStorage 互不串扰
  const context = await browser.createBrowserContext()
  const page = await context.newPage()
  await page.evaluateOnNewDocument((raw) => {
    if (!window.localStorage.getItem('__e2e_seeded')) {
      window.localStorage.clear()
      window.localStorage.setItem('pipeline-patrol:entries', raw)
      window.localStorage.setItem('__e2e_seeded', '1')
    }
  }, json)
  return page
}

const MAIN_ROWS = '.table-scroll tbody tr'

async function clickReportOnRow(page, biz) {
  await page.evaluate((target, sel) => {
    const tr = [...document.querySelectorAll(sel)].find((r) => r.textContent.includes(target))
    if (!tr) throw new Error(`找不到行 ${target}`)
    const btn = [...tr.querySelectorAll('button.link')].find((b) => b.textContent.trim() === '上报隐患')
    if (!btn) throw new Error(`行 ${target} 没有上报隐患按钮`)
    btn.click()
  }, biz, MAIN_ROWS)
}

async function rowStatus(page, biz) {
  return page.evaluate((target, sel) => {
    const tr = [...document.querySelectorAll(sel)].find((r) => r.textContent.includes(target))
    return tr ? tr.getAttribute('data-status') : null
  }, biz, MAIN_ROWS)
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

const browser = await puppeteer.launch({
  executablePath: CHROMIUM,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})

let failures = 0
function check(name, cond, detail = '') {
  if (cond) console.log(`  ✓ ${name}`)
  else { failures++; console.log(`  ✗ ${name} ${detail}`) }
}

// ---------- 场景一：性能 + 撞键旧档办理（三次测量） ----------
console.log('场景一：6 倍降速下三次合格上报（每次新开等量试验档）')
const intervals = []
for (let round = 1; round <= 3; round++) {
  const page = await newPage(browser, archiveJson())
  const cdp = await page.createCDPSession()
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 })
  await page.goto(`${BASE}/finding`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('tbody tr')

  // 探针：按下上报隐患（document 捕获阶段，先于应用处理器）→ 随后首个定时事件开始
  await page.evaluate(() => {
    document.addEventListener('click', (event) => {
      const btn = event.target.closest('button')
      if (btn && btn.textContent.trim() === '上报隐患') {
        window.__t0 = performance.now()
        setTimeout(() => { window.__t1 = performance.now() })
      }
    }, true)
  })
  await clickReportOnRow(page, 'F-OLD-B')
  await page.waitForFunction(() => window.__t1 !== undefined)
  const interval = await page.evaluate(() => window.__t1 - window.__t0)
  intervals.push(interval)

  check(`第 ${round} 次：F-OLD-B 被确认`, (await rowStatus(page, 'F-OLD-B')) === '已确认')
  check(`第 ${round} 次：F-OLD-A 未被动过`, (await rowStatus(page, 'F-OLD-A')) === '待确认')

  // 从原入口再登记 F-NEW-C
  await page.click('[data-testid="open-create"]')
  await page.waitForSelector('[data-testid="create-modal"]')
  for (const [field, value] of [['隐患类型', '沉降'], ['发现时刻', '2026-01-03'], ['所在桩号', 'K1+000'], ['登记编号', 'F-NEW-C']]) {
    await page.type(`[data-testid="create-${field}"]`, value)
  }
  await page.click('[data-testid="submit-create"]')
  await page.waitForFunction(() => !document.querySelector('[data-testid="create-modal"]'))

  const stored = await page.evaluate(() => JSON.parse(window.localStorage.getItem('pipeline-patrol:entries:finding')))
  const newRow = stored.find((r) => r['登记编号'] === 'F-NEW-C')
  const usedKeys = stored.filter((r) => r !== newRow).map((r) => String(r.id))
  check(`第 ${round} 次：F-NEW-C 获得独立登记键`, newRow && !usedKeys.includes(String(newRow.id)), JSON.stringify(stored.map(r => r.id)))
  check(`第 ${round} 次：新键为 9007199254740993`, String(newRow?.id) === '9007199254740993')

  // 重开后实际采用的是对应隐患，历史巡检条数保持原样
  await page.reload({ waitUntil: 'networkidle0' })
  await page.waitForSelector('tbody tr')
  check(`第 ${round} 次：重开后 F-OLD-B 仍已确认`, (await rowStatus(page, 'F-OLD-B')) === '已确认')
  check(`第 ${round} 次：重开后 F-OLD-A 仍待确认`, (await rowStatus(page, 'F-OLD-A')) === '待确认')
  const patrolCount = await page.evaluate(() => {
    const legacy = JSON.parse(window.localStorage.getItem('pipeline-patrol:entries'))
    const own = window.localStorage.getItem('pipeline-patrol:entries:patrol')
    return own ? JSON.parse(own).length : (legacy.patrol || []).length
  })
  check(`第 ${round} 次：历史巡检 8000 条保持原样`, patrolCount === 8000, `实际 ${patrolCount}`)
  console.log(`  第 ${round} 次按键→首个定时事件间隔：${interval.toFixed(1)} ms`)
  await page.close()
}
const med = median(intervals)
console.log(`  三次居中值：${med.toFixed(1)} ms（要求 ≤ 120 ms）`)
check('居中值 ≤ 120 ms', med <= 120)

// ---------- 场景二：旧档复核（补核） ----------
console.log('场景二：已办过的旧档复核')
{
  const archive = archiveJson({
    finding: [findingRow(9007199254740992, 'F-OLD-A', '已确认', '腐蚀'), findingRow('__ID_B__', 'F-OLD-B', '待确认', '泄漏')],
    repair: [repairRow(1, 'WX-OLD-B', 'REPA-OLD-B', '已确认'), repairRow(2, 'WX-OLD-B', 'REPA-OLD-B2', '待确认')],
  })
  const page = await newPage(browser, archive)
  await page.goto(`${BASE}/repair`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('tbody tr')

  // 查阅旧档不改变已有下达状态
  const statuses = await page.evaluate(() => {
    const rows = JSON.parse(window.localStorage.getItem('pipeline-patrol:entries:repair'))
    return rows.map((r) => r.status)
  })
  check('打开旧档后两笔维修状态保持原样', JSON.stringify(statuses) === JSON.stringify(['已确认', '待确认']), JSON.stringify(statuses))

  // 老回执（WX-OLD-B 已下达）依据不成立，经办人一眼能看出
  const badgeText = await page.evaluate((sel) => {
    const tr = [...document.querySelectorAll(sel)].find((r) => r.textContent.includes('REPA-OLD-B') && !r.textContent.includes('REPA-OLD-B2'))
    return tr?.querySelector('.basis-badge')?.textContent.trim() ?? '(无徽标)'
  }, MAIN_ROWS)
  check('WX-OLD-B 老回执显示依据不成立', badgeText === '依据不成立', badgeText)

  // 依据不足时从原单继续提交会被拦下并留回执
  await page.evaluate((sel) => {
    const tr = [...document.querySelectorAll(sel)].find((r) => r.textContent.includes('REPA-OLD-B2'))
    ;[...tr.querySelectorAll('button.link')].find((b) => b.textContent.trim() === '下达维修').click()
  }, MAIN_ROWS)
  await new Promise((r) => setTimeout(r, 200))
  check('依据不足时下达被拦下', (await rowStatus(page, 'REPA-OLD-B2')) === '待确认')
  const errText = await page.evaluate(() => document.querySelector('.error-text')?.textContent ?? '')
  check('拦下提示对应隐患尚未确认', errText.includes('对应隐患尚未确认'), errText)

  // 补核：到隐患页面把真正的 F-OLD-B 上报确认
  await page.goto(`${BASE}/finding`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('tbody tr')
  await clickReportOnRow(page, 'F-OLD-B')
  await new Promise((r) => setTimeout(r, 200))
  check('补核后 F-OLD-B 已确认', (await rowStatus(page, 'F-OLD-B')) === '已确认')
  check('补核不改变 F-OLD-A 原办理结果', (await rowStatus(page, 'F-OLD-A')) === '已确认')
  const findingReceipts = await page.evaluate(() => document.querySelector('[data-testid="receipts"]')?.textContent ?? '')
  check('隐患页回执可回查（F-OLD-B 上报）', findingReceipts.includes('F-OLD-B') && findingReceipts.includes('上报隐患'))

  // 回到维修台账：老回执恢复有效，从原单继续下达
  await page.goto(`${BASE}/repair`, { waitUntil: 'networkidle0' })
  await page.waitForSelector('tbody tr')
  const badgeAfter = await page.evaluate((sel) => {
    const tr = [...document.querySelectorAll(sel)].find((r) => r.textContent.includes('REPA-OLD-B') && !r.textContent.includes('REPA-OLD-B2'))
    return tr?.querySelector('.basis-badge')?.textContent.trim() ?? '(无徽标)'
  }, MAIN_ROWS)
  check('补核后老回执依据成立', badgeAfter === '依据成立', badgeAfter)
  await page.evaluate((sel) => {
    const tr = [...document.querySelectorAll(sel)].find((r) => r.textContent.includes('REPA-OLD-B2'))
    ;[...tr.querySelectorAll('button.link')].find((b) => b.textContent.trim() === '下达维修').click()
  }, MAIN_ROWS)
  await new Promise((r) => setTimeout(r, 200))
  check('补核后 WX-OLD-B2 实际下达', (await rowStatus(page, 'REPA-OLD-B2')) === '已确认')
  check('同号另一笔维修状态不被连带改变', (await rowStatus(page, 'REPA-OLD-B')) === '已确认')
  const repairReceipts = await page.evaluate(() => document.querySelector('[data-testid="receipts"]')?.textContent ?? '')
  check('维修回执可回查（含未办成与办成）', repairReceipts.includes('未办成') && repairReceipts.includes('下达维修'))
  check('回执依据核对可见', repairReceipts.includes('依据成立') || repairReceipts.includes('依据不成立'))
  await page.close()
}

await browser.close()
console.log(failures ? `\n共 ${failures} 项未通过` : '\n全部通过')
process.exit(failures ? 1 : 0)
