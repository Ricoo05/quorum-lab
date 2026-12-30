import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium, firefox, webkit } from 'playwright'

const engine = { chromium, firefox, webkit }[process.env.TEST_ENGINE || 'chromium']
const url = new URL('../dist/index.html', import.meta.url).href
const report = JSON.parse(await readFile(new URL('../native/evidence.json', import.meta.url), 'utf8'))
let browser
before(async () => {
  browser = await engine.launch()
})
after(async () => {
  await browser?.close()
})

async function open(t, width = 1366, hash = '#system') {
  const context = await browser.newContext({ offline: true, viewport: { width, height: 900 } })
  const page = await context.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  t.after(async () => {
    await context.close()
    assert.deepEqual(errors, [])
  })
  await page.goto(url + hash)
  if (hash) await page.getByRole('heading', { name: 'Sharded key-value store' }).waitFor()
  return page
}
const click = (page, name) => page.getByRole('button', { name, exact: true }).click()

test('the key router uses UTF-8 byte limits and unsigned 32-bit FNV-1a', async (t) => {
  const page = await open(t, 390)
  const key = page.getByRole('textbox', { name: 'Write key' })
  for (const [value, shard] of [
    ['a', 0],
    ['résumé', 3],
    ['存储/42', 3],
    ['🦀'.repeat(32), 1],
    ['x'.repeat(128), 4],
  ]) {
    await key.fill(value)
    assert.equal(await page.locator('.sd-request b').textContent(), 'S' + shard)
    assert.equal(await key.getAttribute('aria-invalid'), 'false')
  }
  for (const value of ['🦀'.repeat(32) + 'a', 'x'.repeat(129), '']) {
    await key.fill(value)
    assert.equal(await key.getAttribute('aria-invalid'), 'true')
    assert.equal(await page.locator('.sd-route').count(), 0)
    assert.ok(await page.getByRole('button', { name: 'Break quorum' }).isDisabled())
  }
  await click(page, 'Reset')
  await click(page, 'Stop N1')
  await click(page, 'Break quorum')
  assert.match(await page.locator('.sd-result').innerText(), /S2 blocked/)
  assert.equal(await page.locator('.sd-route.sd-broken').count(), 2)
  assert.ok(await page.getByRole('button', { name: 'Start N1' }).isVisible())
  assert.match(await page.locator('.sd-trial').innerText(), /Model only/)
  for (const width of [320, 390, 768, 1024, 1366]) {
    await page.setViewportSize({ width, height: 844 })
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'Overflow at ' + width,
    )
  }
})

test('all 32 process masks and 160 shard choices agree with majority voting', async (t) => {
  const page = await open(t)
  // Gray code changes just one process between consecutive masks.
  let previous = 0
  for (let step = 0; step < 32; step++) {
    const mask = step ^ (step >> 1)
    const offline = (node) => (mask & (1 << (node - 1))) !== 0
    if (step) {
      const node = 1 + Math.log2(previous ^ mask)
      await click(page, (offline(node) ? 'Stop N' : 'Start N') + node)
    }
    previous = mask
    const counts = Array.from(
      { length: 5 },
      (_, shard) => [0, 1, 2].filter((offset) => !offline(1 + ((shard + offset) % 5))).length,
    )
    const writable = counts.filter((n) => n >= 2).length
    assert.equal(await page.locator('.sd-result b').textContent(), writable + ' / 5 writable shards')
    for (const [shard, count] of counts.entries()) {
      await click(page, `Route to S${shard}, ${count} of 3 replicas online`)
      assert.equal(await page.locator('.sd-route').count(), 3)
      assert.equal(await page.locator('.sd-route.sd-broken').count(), 3 - count)
      assert.equal(
        await page.locator('.sd-result strong').textContent(),
        'S' + shard + (count >= 2 ? ' writable' : ' blocked'),
      )
    }
  }
})

test('the recorded matrix reproduces every outage and exports the original run', async (t) => {
  const page = await open(t)
  assert.equal(report.full, true)
  assert.equal(report.outages.length, 15)
  const benchmark = page.locator('.sd-metrics')
  const before = await benchmark.innerText()
  assert.ok(before.includes(report.workload.p95_ms.toFixed(2)))
  for (const trial of report.outages) {
    const label = trial.down.map((node) => 'N' + node).join(' + ') + ' offline'
    await click(page, label + ', ' + trial.writable.length + ' writable')
    assert.ok((await page.locator('.sd-trial').innerText()).includes(label))
    for (const shard of trial.unavailable) {
      assert.ok((await page.locator('.sd-trial').innerText()).includes('S' + shard))
    }
    const counts = await page.locator('.sd-shard small').allTextContents()
    const writable = counts.flatMap((count, id) => (Number(count[0]) >= 2 ? [id] : []))
    assert.deepEqual(writable, trial.writable)
    assert.ok(trial.recovered)
  }
  assert.equal(await benchmark.innerText(), before)
  const [download] = await Promise.all([page.waitForEvent('download'), click(page, 'Export JSON')])
  assert.deepEqual(JSON.parse(await readFile(await download.path(), 'utf8')), report)
})

test('Back and Forward restore separate simulator and compare visits across System design', async (t) => {
  const page = await open(t, 768, '')
  const timeline = page.getByRole('slider', { name: 'Virtual time in milliseconds' })
  const active = (name) => page.getByRole('button', { name, pressed: true, exact: true }).waitFor()
  await timeline.fill('421')
  await click(page, 'System design')
  await active('System design')
  const key = page.getByRole('textbox', { name: 'Write key' })
  await key.fill('invoice/83')
  await click(page, 'Stop N4')
  await click(page, 'Compare')
  await active('Compare')
  await timeline.fill('839')
  await page.goBack()
  await active('System design')
  assert.equal(await key.inputValue(), 'invoice/83')
  assert.ok(await page.getByRole('button', { name: 'Start N4' }).isVisible())
  await page.goBack()
  await active('Simulator')
  assert.equal(await timeline.inputValue(), '421')
  await page.goForward()
  await active('System design')
  await page.goForward()
  await active('Compare')
  assert.equal(await timeline.inputValue(), '839')
})
