import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { after, before, test } from 'node:test'
import { chromium, firefox, webkit } from 'playwright'

import { simulate } from '../src/engine/index.ts'
import { analyze } from '../src/lab/report.ts'
import { validateScenario } from '../src/validate.ts'

const engine = { chromium, firefox, webkit }[process.env.TEST_ENGINE || 'chromium']
const url = new URL('../dist/index.html', import.meta.url).href
let browser
before(async () => {
  browser = await engine.launch()
})
after(async () => {
  await browser?.close()
})

const button = (root, name) => root.getByRole('button', { name, exact: typeof name === 'string' })
const click = (root, name) => button(root, name).click()
const dialog = (page) => page.getByRole('dialog')
const timeline = (page) => page.getByRole('slider', { name: 'Virtual time in milliseconds' })
const now = async (page) => Number(await timeline(page).inputValue())
const seek = (page, ms) => timeline(page).fill(String(ms))
const choose = async (page, name) => {
  await click(page, /^Choose scenario,/)
  await click(dialog(page), new RegExp('^' + name))
}
const upload = async (page, source) => {
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), click(page, 'Import scenario')])
  await picker.setFiles({ name: 'case.json', mimeType: 'application/json', buffer: Buffer.from(source) })
}
const download = async (page, name) => {
  const [file] = await Promise.all([page.waitForEvent('download'), click(page, name)])
  assert.match(file.suggestedFilename(), /\.json$/)
  return JSON.parse(await readFile(await file.path(), 'utf8'))
}

// Each test opens the actual distributable from disk in a fresh offline profile.
async function open(t, mobile = false, hash = '') {
  const context = await browser.newContext({
    offline: true,
    acceptDownloads: true,
    isMobile: mobile && engine !== firefox,
    hasTouch: mobile,
    viewport: mobile ? { width: 390, height: 844 } : { width: 1366, height: 900 },
  })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  const external = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('request', (request) => {
    if (request.url().split('#')[0] !== url && !['data:', 'blob:'].includes(new URL(request.url()).protocol)) {
      external.push(request.url())
    }
  })
  t.after(async () => {
    await context.close()
    assert.deepEqual(errors, [], 'Uncaught browser or console errors')
    assert.deepEqual(external, [], 'The offline build requested an external resource')
  })
  await page.goto(url + hash)
  await button(page, /^Choose scenario,/).waitFor()
  await page.evaluate(() => document.fonts.ready)
  return page
}

test('timeline, keyboard steps and live playback share a single clock', async (t) => {
  const page = await open(t)
  assert.equal(await button(page, /^Inspect node /).count(), 5)
  await page.keyboard.press('ArrowRight')
  assert.equal(await now(page), 3000)
  await page.keyboard.press('ArrowLeft')
  assert.ok((await now(page)) < 3000)
  await click(page, 'Restart playback')
  assert.equal(await now(page), 0)
  assert.ok(await button(page, 'Previous event').isDisabled())
  await page.getByLabel('Playback speed').selectOption('0.5')
  await click(page, 'Play')
  await page.waitForFunction(() => document.querySelector('input[type=range]').valueAsNumber > 100)
  await click(page, 'Pause')
  assert.ok((await now(page)) > 100)
  await click(page, /^Jump to Isolate A, B/)
  assert.equal(await now(page), 3000)
  await click(page, 'Next event')
  assert.ok((await now(page)) > 3000)
  await click(page, 'Previous event')
  assert.equal(await now(page), 3000)
  await timeline(page).press('End')
  assert.equal(await now(page), 12000)
  assert.ok(await button(page, 'Next event').isDisabled())
  await click(page, 'Replay')
  await click(page, 'Pause')
  assert.ok((await now(page)) < 12000)
})

test('event filters rewind to a partition, pending write and eventual repair', async (t) => {
  const page = await open(t)
  const filter = page.getByLabel('Filter events')
  await timeline(page).press('End')
  await filter.selectOption('Faults')
  assert.equal(await button(page, /Write committed/).count(), 0)
  await click(page, /Isolated A, B from the cluster/)
  assert.equal(await now(page), 3000)
  await seek(page, 5000)
  assert.equal(await button(page, /^Inspect node [A-Z], leader/).count(), 2)
  await click(page, 'Inspect node A, leader')
  const pending = dialog(page).getByText('region=south')
  assert.ok(await pending.isVisible())
  assert.ok(await dialog(page).getByText('Pending').isVisible())
  await page.keyboard.press('Escape')
  await filter.selectOption('Writes')
  await click(page, /A appended region=south/)
  assert.equal(await now(page), 3900)
  await timeline(page).press('End')
  assert.ok(await button(page, /A replaced its log/).isVisible())
  await click(page, 'State')
  assert.equal(await page.getByRole('table').getByText('region=north').count(), 5)
  assert.equal(await page.getByRole('table').getByText('region=south').count(), 0)
})

test('presets, cluster settings and a blank schedule stay editable', async (t) => {
  const page = await open(t)
  await choose(page, 'Leader crash')
  assert.equal(await now(page), 0)
  await seek(page, 2300)
  assert.ok(await button(page, 'Inspect node A, offline').isVisible())
  await click(page, 'Scenario settings')
  await dialog(page).getByLabel('Scenario name').fill('New experiment')
  await dialog(page).getByLabel('Nodes').selectOption('7')
  await dialog(page).getByLabel('Seed').fill('201')
  await dialog(page).getByLabel('Duration (ms)').fill('9000')
  await dialog(page).getByLabel('Start with an empty schedule').check()
  await click(dialog(page), 'Apply settings')
  assert.ok(await button(page, 'Choose scenario, New experiment').isVisible())
  assert.equal(await button(page, /^Inspect node /).count(), 7)
  assert.equal(await timeline(page).getAttribute('max'), '9000')
  assert.equal(await button(page, /^Jump to/).count(), 0)
  const s = await download(page, 'Export scenario')
  assert.deepEqual(s, {
    name: 'New experiment',
    size: 7,
    seed: 201,
    mode: 'raft',
    version: 1,
    duration: 9000,
    actions: [],
  })
})

test('fault edits are replayed at the requested time and can be undone and redone', async (t) => {
  const page = await open(t)
  const original = await now(page)
  await click(page, 'Inject fault')
  await click(dialog(page), 'B')
  await dialog(page).getByLabel('Time (ms)').fill('2100')
  await click(dialog(page), 'Apply partition')
  assert.equal(await now(page), 2100)
  assert.ok(await page.getByText(/Split AB \/ CDE/).isVisible())
  await click(page, 'Undo edit')
  assert.equal(await now(page), original)
  assert.equal(await page.getByText(/Split AB \/ CDE/).count(), 0)
  await click(page, 'Redo edit')
  assert.equal(await now(page), 2100)
  await click(page, 'Inject fault')
  await click(dialog(page), 'Apply heal')
  assert.equal(await page.getByText(/Split AB \/ CDE/).count(), 0)
  await click(page, 'Inspect node A, leader')
  await click(dialog(page), 'Crash node A')
  await click(page, 'Inspect node A, offline')
  await click(dialog(page), 'Restart node A')
  assert.ok(await button(page, 'Inspect node A, follower').isVisible())
  await click(page, 'Inject fault')
  await click(dialog(page), /^network$/i)
  await dialog(page).getByLabel('Latency (ms)').fill('140')
  await dialog(page).getByLabel('Packet loss (%)').fill('80')
  await click(dialog(page), 'Apply network')
  assert.ok(await page.getByText('140 ms · 80% loss', { exact: true }).isVisible())
  const s = await download(page, 'Export scenario')
  assert.deepEqual(
    s.actions.filter((a) => a.at === 2100).map((a) => a.type),
    ['partition', 'heal', 'crash', 'restart', 'network'],
  )
  assert.ok(
    s.actions.some((a) => a.at === 9800),
    'Existing future actions were preserved',
  )
})

test('a targeted write validates the key, commits, and appears in exported data', async (t) => {
  const page = await open(t)
  await click(page, 'Inspect node A, leader')
  await click(dialog(page), 'Write here')
  const form = dialog(page)
  assert.equal(await form.getByLabel('Send to').inputValue(), '0')
  await form.getByLabel('Key').fill('invalid key')
  await form.getByLabel('Value').fill('canary')
  await click(form, 'Submit write')
  assert.match(await form.getByRole('alert').innerText(), /key must start/)
  await form.getByLabel('Key').fill('deployment')
  await click(form, 'Submit write')
  await click(page, 'Next event')
  assert.ok(await button(page, /A committed deployment=canary/).isVisible())
  await click(page, 'Checks passing')
  const report = await download(page, 'Report')
  const { trace, scenario } = await download(page, 'Full trace')
  // Compare the browser artifact against the engine loaded directly by Node.
  const expected = simulate(validateScenario(scenario))
  assert.deepEqual(trace, JSON.parse(JSON.stringify(expected)))
  assert.deepEqual(report, JSON.parse(JSON.stringify(analyze(scenario, expected))))
  assert.equal(report.writes.find((w) => w.key === 'deployment').status, 'committed')
  await click(dialog(page), /deployment=canary/)
  await click(page, 'Undo edit')
  await timeline(page).press('End')
  assert.equal(await page.getByText(/deployment=canary/).count(), 0)
})

test('fault finder yields a replayable witness and synchronized comparison', async (t) => {
  const page = await open(t)
  await click(page, 'Fault finder')
  await dialog(page).getByLabel('Search seed').fill('45')
  await click(dialog(page), 'Find conflict')
  assert.ok(await dialog(page).getByText('region=west', { exact: true }).isVisible())
  assert.ok(await dialog(page).getByText('region=east', { exact: true }).isVisible())
  const s = validateScenario(await download(page, 'Save case'))
  const report = analyze(s, simulate(s))
  assert.ok(report.conflict)
  await click(dialog(page), 'Compare runs')
  assert.equal(await now(page), report.conflict.right.at)
  assert.equal(await button(page, /^Inspect node /).count(), s.size * 2)
  assert.ok(await page.getByText(/No safety failures observed/).isVisible())
  const proof = page.getByText(/committed west and .* committed east/)
  assert.ok(await proof.isVisible())
  await click(page, 'Restart playback')
  assert.equal(await proof.count(), 0)
  assert.equal(await page.getByText(/No safety failures observed/).count(), 2)
  await seek(page, report.conflict.right.at)
  assert.ok(await proof.isVisible())
  await click(page, 'Simulator')
  await click(page, 'Safety violation')
  assert.ok(
    await dialog(page)
      .getByText(/Committed prefix/)
      .isVisible(),
  )
})

test('bad imports preserve the current run and a JSON round trip preserves custom actions', async (t) => {
  const page = await open(t)
  for (const [input, message] of [
    ['{', /valid JSON/],
    [JSON.stringify({ version: 1, size: 4 }), /3, 5 or 7/],
    ['x'.repeat(128 * 1024 + 1), /128 KiB/],
  ]) {
    await upload(page, input)
    assert.match(await page.getByRole('alert').innerText(), message)
    await click(page, 'Dismiss error')
    assert.ok(await button(page, 'Choose scenario, Leader isolation').isVisible())
    assert.ok(await button(page, 'Undo edit').isDisabled())
  }
  await click(page, 'Write data')
  await dialog(page).getByLabel('Value').fill('<b>literal</b>')
  await click(dialog(page), 'Submit write')
  const original = await download(page, 'Export scenario')
  await choose(page, 'Packet storm')
  assert.ok(await button(page, 'Choose scenario, Packet storm').isVisible())
  await upload(page, JSON.stringify(original))
  await button(page, 'Choose scenario, Leader isolation').waitFor()
  assert.deepEqual(await download(page, 'Export scenario'), original)
  await timeline(page).press('End')
  assert.ok(await button(page, /A committed region=<b>literal<\/b>/).isVisible())
})

test('phone layout supports selecting a case, inspecting a node and switching views', async (t) => {
  const page = await open(t, true)
  const fits = async () =>
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= 391),
      'Page overflows the phone viewport',
    )
  await fits()
  await choose(page, 'Quorum loss')
  await seek(page, 4000)
  await button(page, 'Inspect node G, offline').tap()
  await button(dialog(page), 'Restart node G').tap()
  assert.ok(await button(page, 'Inspect node G, follower').isVisible())
  await fits()
  await button(page, 'Compare').tap()
  assert.equal(await button(page, /^Inspect node /).count(), 14)
  await fits()
  await button(page, 'Simulator').tap()
  await button(page, 'State').tap()
  assert.ok(await page.getByRole('columnheader', { name: 'Applied values' }).isVisible())
  await fits()
})

test('restart eligibility follows the edited fault time even when the cursor is at zero', async (t) => {
  const page = await open(t)
  await choose(page, 'Leader crash')
  assert.equal(await now(page), 0)
  await click(page, 'Inject fault')
  const form = dialog(page)
  await click(form, /^restart$/i)
  const apply = button(form, 'Apply restart')
  assert.ok(await apply.isDisabled())
  await form.getByLabel('Time (ms)').fill('4000')
  assert.ok(await apply.isEnabled())
  assert.equal(await form.getByRole('combobox').inputValue(), '0')
  await apply.click()
  assert.equal(await now(page), 4000)
  assert.ok(await button(page, 'Inspect node A, follower').isVisible())
  await click(page, 'Undo edit')
  await seek(page, 4000)
  assert.ok(await button(page, 'Inspect node A, offline').isVisible())
})

test('packet history only shows drops known at the selected millisecond', async (t) => {
  const page = await open(t)
  const schedule = await download(page, 'Export scenario')
  const first = simulate(schedule).packets[0]
  const cut = first.end - 1
  schedule.name = 'In-flight partition'
  schedule.actions.unshift({ type: 'partition', at: cut, group: [first.to] })
  await upload(page, JSON.stringify(schedule))
  // FileChooser.setFiles returns before File.text resolves. Seeking a previous
  // schedule would let the async import reset the clock after this step.
  await button(page, 'Choose scenario, In-flight partition').waitFor()
  await seek(page, cut - 1)
  assert.equal(await now(page), cut - 1)
  await click(page, 'Inspect packets')
  const form = dialog(page)
  const filter = form.getByLabel('Status')
  await filter.selectOption('Dropped')
  assert.match(await form.innerText(), /0 packets through/)
  await filter.selectOption('In flight')
  const expected = simulate(schedule).packets.filter(
    (p) => p.kind === 'vote' && p.start < cut && p.end >= cut && (p.dropAt ?? Infinity) >= cut,
  )
  assert.ok(expected.length > 0)
  await form
    .getByText(/RequestVote/)
    .first()
    .waitFor()
  assert.equal(await form.getByText(/RequestVote/).count(), expected.length)
  await page.keyboard.press('Escape')
  await seek(page, cut)
  await click(page, 'Inspect packets')
  await filter.selectOption('Dropped')
  const row = button(form, /partition/).first()
  assert.match(await row.innerText(), /RequestVote/)
  await row.click()
  assert.equal(await now(page), first.start)
  await seek(page, 10000)
  await click(page, 'Inspect packets')
  assert.ok(await button(form, 'Previous page').isDisabled())
  await click(form, 'Next page')
  assert.ok(await button(form, 'Previous page').isEnabled())
  await form.getByLabel('Endpoint').selectOption('0')
  assert.ok(await button(form, 'Previous page').isDisabled())
})

test('an invalid partition and an invalid cluster resize preserve the original schedule', async (t) => {
  const page = await open(t)
  await choose(page, 'Quorum loss')
  const original = await download(page, 'Export scenario')
  await click(page, 'Scenario settings')
  const form = dialog(page)
  await form.getByLabel('Nodes').selectOption('3')
  await click(form, 'Apply settings')
  assert.match(await form.getByRole('alert').innerText(), /node must be/)
  await page.keyboard.press('Escape')
  await click(page, 'Inject fault')
  await click(form, 'A')
  await click(form, 'Apply partition')
  assert.match(await form.getByRole('alert').innerText(), /one node on each side/)
  await page.keyboard.press('Escape')
  assert.deepEqual(await download(page, 'Export scenario'), original)
})

// Capture the link instead of relying on clipboard permissions, which vary by engine.
const share = async (page) => {
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => void (window.sharedLink = text) },
    })
  })
  await click(page, 'Copy link to this moment')
  await button(page, 'Link copied').waitFor()
  return page.evaluate(() => window.sharedLink)
}

test('a shared link restores a built-in case, its time and the comparison view', async (t) => {
  const page = await open(t)
  await click(page, 'See two leaders commit different values')
  assert.equal(await now(page), 3000)
  assert.ok(await page.getByText(/committed west and .* committed east/).isVisible())
  const link = await share(page)
  assert.equal(link, 'https://ricoo05.github.io/quorum-lab/#case=conflicting-commits&t=3000&view=compare')
  const other = await open(t, false, new URL(link).hash)
  assert.ok(await button(other, 'Choose scenario, Conflicting commits').isVisible())
  assert.equal(await now(other), 3000)
  assert.ok(await other.getByText(/committed west and .* committed east/).isVisible())
})

test('a shared link carries edits, survives non-ASCII text and opens in an existing tab', async (t) => {
  const page = await open(t)
  await click(page, 'Write data')
  await dialog(page).getByLabel('Value').fill('मुंबई <b>+/=</b>')
  await click(dialog(page), 'Submit write')
  const original = await download(page, 'Export scenario')
  const at = await now(page)
  const { hash } = new URL(await share(page))
  assert.match(hash, /^#run=[\w-]+&t=\d+$/)
  const other = await open(t, true)
  await other.evaluate((value) => void (location.hash = value), hash)
  await other.waitForFunction((value) => document.querySelector('input[type=range]').value === value, String(at))
  assert.deepEqual(await download(other, 'Export scenario'), original)
  await click(other, 'Undo edit')
  assert.notDeepEqual(await download(other, 'Export scenario'), original)
})

test('damaged links explain themselves and leave a working simulator', async (t) => {
  for (const [hash, message] of [
    ['#run=abc', /incomplete or damaged/],
    ['#run=' + Buffer.from('{"version":1,"size":4}').toString('base64url'), /incomplete or damaged/],
    ['#case=missing', /does not exist/],
  ]) {
    const page = await open(t, false, hash)
    assert.match(await page.getByRole('alert').innerText(), message)
    assert.ok(await button(page, 'Choose scenario, Leader isolation').isVisible())
    await click(page, 'Next event')
    assert.equal(await now(page), 3000)
  }
  const page = await open(t, false, '#case=leader-crash&t=99999999')
  assert.equal(await now(page), Number(await timeline(page).getAttribute('max')))
})

test('playback does not skip ahead after the tab was hidden', async (t) => {
  const page = await open(t)
  await click(page, 'Restart playback')
  // Hold animation frames, as a browser does for a hidden tab.
  await page.evaluate(() => {
    const raf = window.requestAnimationFrame.bind(window)
    let held
    window.hold = true
    window.requestAnimationFrame = (f) => raf((at) => (window.hold ? (held = f) : f(at)))
    window.release = () => {
      window.hold = false
      raf(held)
    }
  })
  await click(page, 'Play')
  await page.waitForTimeout(2500)
  await page.evaluate(() => window.release())
  await page.waitForFunction(() => document.querySelector('input[type=range]').valueAsNumber > 0)
  await click(page, 'Pause')
  assert.ok((await now(page)) < 1500)
})

test('a compacted log shows its snapshot, the install and an adjustable threshold', async (t) => {
  const page = await open(t)
  await choose(page, 'Snapshot catch-up')
  await page.getByLabel('Filter events').selectOption('Snapshots')
  await seek(page, 5300)
  const row = (name) => page.getByRole('row').filter({ has: button(page, name) })
  assert.ok(await row(/^A Leader/).getByText('#1–4').isVisible())
  assert.equal(await row(/^E Follower/).getByText('#1–4').count(), 0)
  await click(page, 'Inspect packets')
  assert.ok((await dialog(page).getByText(/InstallSnapshot/).count()) > 0)
  await page.keyboard.press('Escape')
  await seek(page, 5315)
  assert.ok(await button(page, /E installed A’s snapshot through #4/).isVisible())
  await click(page, 'Inspect node E, follower')
  assert.ok(await dialog(page).getByText('snapshot, last term 1').isVisible())
  await page.keyboard.press('Escape')
  await click(page, 'Scenario settings')
  await dialog(page).getByLabel('Recent entries to keep').fill('0')
  await click(dialog(page), 'Apply settings')
  assert.equal((await download(page, 'Export scenario')).keepEntries, 0)
  await timeline(page).press('End')
  assert.ok(await button(page, /B installed A’s snapshot through #8/).isVisible())
  await click(page, 'Undo edit')
  await click(page, 'Scenario settings')
  await dialog(page).getByLabel('Log compaction').selectOption({ label: 'Off, keep whole logs' })
  assert.equal(await dialog(page).getByLabel('Recent entries to keep').count(), 0)
  await click(dialog(page), 'Apply settings')
  const plain = await download(page, 'Export scenario')
  assert.ok(!('compactAfter' in plain) && !('keepEntries' in plain))
  await timeline(page).press('End')
  assert.equal(await page.getByRole('columnheader', { name: 'Snapshot' }).count(), 0)
  assert.equal(await page.getByRole('columnheader', { name: 'Index 8' }).count(), 1)
})

test('Back restores the unlinked simulator and Forward reopens the shared comparison', async (t) => {
  const page = await open(t)
  const link = url + '#case=conflicting-commits&t=3000&view=compare'
  const startingTime = await now(page)
  const checkComparison = async () => {
    await page.getByText(/committed west and .* committed east/).waitFor()
    assert.equal(page.url(), link)
    assert.equal(await now(page), 3000)
    assert.equal(await button(page, 'Compare').getAttribute('aria-pressed'), 'true')
  }
  await page.goto(link)
  await checkComparison()
  await page.goBack()
  await button(page, 'Choose scenario, Leader isolation').waitFor()
  assert.equal(page.url(), url)
  assert.equal(await now(page), startingTime)
  assert.equal(await button(page, 'Simulator').getAttribute('aria-pressed'), 'true')
  await page.goForward()
  await checkComparison()
})

test('Back restores edits to a shared visit without changing a fresh visit to the same link', async (t) => {
  const hash = '#case=leader-isolation&t=1495'
  const page = await open(t, false, hash)
  const original = await download(page, 'Export scenario')
  await click(page, 'Write data')
  await click(dialog(page), 'Submit write')
  await seek(page, 2333)
  await click(page, 'Compare')
  const edited = await download(page, 'Export scenario')
  assert.notDeepEqual(edited, original)

  await click(page, 'System design')
  await page.getByRole('heading', { name: 'Sharded key-value store' }).waitFor()
  await page.goBack()
  await timeline(page).waitFor()
  assert.equal(await now(page), 2333)
  assert.equal(await button(page, 'Compare').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await download(page, 'Export scenario'), edited)

  await page.goForward()
  await page.getByRole('heading', { name: 'Sharded key-value store' }).waitFor()
  await page.goto(url + hash)
  await timeline(page).waitFor()
  assert.equal(await now(page), 1495)
  assert.equal(await button(page, 'Simulator').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await download(page, 'Export scenario'), original)
})

test('Back preserves local edits and the playhead across multiple shared links', async (t) => {
  const page = await open(t)
  await click(page, 'Write data')
  await dialog(page).getByLabel('Value').fill('local edit')
  await click(dialog(page), 'Submit write')
  await seek(page, 2050)
  const edited = await download(page, 'Export scenario')
  await page.goto(url + '#case=leader-crash&t=4000')
  await button(page, 'Choose scenario, Leader crash').waitFor()
  await page.goto(url + '#case=snapshot-catch-up&t=5300')
  await button(page, 'Choose scenario, Snapshot catch-up').waitFor()
  await page.goBack()
  await button(page, 'Choose scenario, Leader crash').waitFor()
  assert.equal(await now(page), 4000)
  await page.goBack()
  await button(page, 'Choose scenario, Leader isolation').waitFor()
  assert.equal(await now(page), 2050)
  assert.deepEqual(await download(page, 'Export scenario'), edited)
})
