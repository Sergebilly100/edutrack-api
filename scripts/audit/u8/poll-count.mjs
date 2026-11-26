// Mesure des appels API au repos : connexion par l'interface, puis observation sans toucher à la page.
import { chromium, devices } from '/Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-web/node_modules/@playwright/test/index.mjs'
const [base, loginPath, ident, next, observeS = '150'] = process.argv.slice(2)
const browser = await chromium.launch()
const context = await browser.newContext({ ...devices['Pixel 5'], serviceWorkers: 'block' })
const page = await context.newPage()
const hits = []
let t0 = 0
page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/v1/')) hits.push({ t: Date.now() - t0, m: r.method(), p: u.pathname.replace('/api/v1', '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':id') }) })
await page.goto(new URL(loginPath, base).toString())
await page.locator('input:not([type=password])').first().fill(ident)
await page.locator('input[type=password]').first().fill('PerfAudit2026!')
await page.locator('button[type=submit]').first().click()
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 30000 })
if (next) await page.goto(new URL(next, base).toString())
await page.waitForLoadState('networkidle')
await page.waitForTimeout(8000)
const settled = hits.length
t0 = Date.now(); hits.length = 0
const observe = Number(observeS) * 1000
await page.waitForTimeout(observe)
const counts = new Map()
for (const h of hits) counts.set(`${h.m} ${h.p}`, (counts.get(`${h.m} ${h.p}`) ?? 0) + 1)
console.log(`page=${page.url().replace(base, '')} requêtes pendant le chargement=${settled}`)
console.log(`observation ${observeS} s au repos : ${hits.length} requêtes = ${(hits.length / (observe / 60000)).toFixed(1)} req/min`)
for (const [k, v] of [...counts].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)} × ${k}  (${(v / (observe / 60000)).toFixed(1)}/min)`)
await browser.close()
