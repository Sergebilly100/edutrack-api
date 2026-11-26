// Poids du DOM et du rendu par page (CPU ×4, connexion par l'interface).
import { chromium, devices } from '/Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-web/node_modules/@playwright/test/index.mjs'
const [base, ident, ...paths] = process.argv.slice(2)
const browser = await chromium.launch()
const context = await browser.newContext({ ...devices['Pixel 5'], serviceWorkers: 'block' })
const page = await context.newPage()
await page.goto(new URL('/login', base).toString())
await page.locator('input:not([type=password])').first().fill(ident)
await page.locator('input[type=password]').first().fill('PerfAudit2026!')
await page.locator('button[type=submit]').first().click()
await page.waitForURL((u) => !u.pathname.includes('login'), { timeout: 30000 })
const cdp = await context.newCDPSession(page)
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
for (const path of paths) {
  const t0 = Date.now()
  await page.goto(new URL(path, base).toString(), { waitUntil: 'networkidle', timeout: 120000 }).catch(() => {})
  await page.waitForTimeout(1500)
  const m = await page.evaluate(() => {
    const longTasks = performance.getEntriesByType('longtask')
    return { nodes: document.querySelectorAll('*').length, rows: document.querySelectorAll('tr, li, [role=row], [role=listitem]').length, heapMiB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576), path: location.pathname, text: (document.body.innerText || '').length }
  })
  console.log(`${path.padEnd(26)} -> ${m.path.padEnd(22)} DOM=${String(m.nodes).padStart(6)} lignes≈${String(m.rows).padStart(5)} tas=${m.heapMiB} Mio texte=${m.text} (${Date.now() - t0} ms)`)
}
await browser.close()
