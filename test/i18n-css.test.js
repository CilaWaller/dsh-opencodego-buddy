import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Keys the two locale objects define. Both must stay complete: a missing key
 * renders as nothing at all, which reads as "the page forgot this line"
 * rather than as an error.
 */
function localeKeys(objectName) {
  const start = client.indexOf(`const ${objectName} = {`)
  assert.ok(start > 0, `${objectName} exists`)
  // Walk to the matching close brace so nested arrays/objects are skipped.
  let depth = 0
  let end = start
  for (let i = client.indexOf('{', start); i < client.length; i += 1) {
    if (client[i] === '{') depth += 1
    else if (client[i] === '}') {
      depth -= 1
      if (depth === 0) { end = i; break }
    }
  }
  const body = client.slice(start, end)
  return new Set([...body.matchAll(/^\s{6}([A-Za-z][A-Za-z0-9_]*):/gm)].map((m) => m[1]))
}

const ZH_KEYS = localeKeys('ZH')
const EN_KEYS = localeKeys('EN')

test('i18n: both locales define the same keys', () => {
  const missingInEn = [...ZH_KEYS].filter((k) => !EN_KEYS.has(k)).sort()
  const missingInZh = [...EN_KEYS].filter((k) => !ZH_KEYS.has(k)).sort()
  assert.deepEqual(missingInEn, [], `EN is missing: ${missingInEn.join(', ')}`)
  assert.deepEqual(missingInZh, [], `ZH is missing: ${missingInZh.join(', ')}`)
})

test('i18n: every key the pages read is defined in both locales', () => {
  const used = new Set([...client.matchAll(/\bT\.([A-Za-z][A-Za-z0-9_]*)/g)].map((m) => m[1]))
  const missing = [...used].filter((k) => !ZH_KEYS.has(k) || !EN_KEYS.has(k)).sort()
  assert.deepEqual(missing, [], `undefined locale keys: ${missing.join(', ')}`)
})

test('i18n: the new usage and speed keys exist', () => {
  for (const key of ['tabUsage', 'usageScope', 'usageRouteOg', 'usageRouteNv', 'usageColTps',
    'usageStatTps', 'usageStatTtft', 'usageChartTitle', 'usageModelTitle', 'nvColSpeed',
    'nvSpeedTip', 'quotaSectionTitle', 'usageEmpty', 'usageNone', 'usageTipTps',
    'usageChartHour', 'usageChartDay', 'usageChartWeek', 'usageChartRangeHour',
    'usageChartRangeDay', 'usageChartRangeWeek', 'usageChartHint', 'usageUnavailable']) {
    assert.ok(ZH_KEYS.has(key), `ZH defines ${key}`)
    assert.ok(EN_KEYS.has(key), `EN defines ${key}`)
  }
  // The failure card was removed from the stat grid on purpose.
  assert.ok(!ZH_KEYS.has('usageStatFail'), 'the failed-today card is gone')
})

test('i18n: no key is defined that the pages never read', () => {
  const read = new Set([...client.matchAll(/\bT\.([A-Za-z][A-Za-z0-9_]*)/g)].map((m) => m[1]))
  // The quota block indexes its three windows by variable (`T[key]`, `T[s.k]`),
  // which the dot-sweep above cannot see; they are read.
  for (const key of ['rolling', 'weekly', 'monthly', 'providerMin', 'providerMax']) read.add(key)
  // A dictionary entry nobody reads is copy that will silently rot: the
  // translation drifts, the page never changes, and the next reader trusts it.
  //
  // `usageTipTps` survives this sweep on purpose — the test above pins that
  // key as existing, so deleting it from under that assertion would be a
  // weaker suite rather than a cleaner dictionary. Every other key below is
  // checked against the code, in both languages.
  const pinned = new Set(['usageTipTps'])
  const dead = [...ZH_KEYS].filter((k) => !read.has(k) && !pinned.has(k)).sort()
  assert.deepEqual(dead, [], `keys defined but never read: ${dead.join(', ')}`)
  // Both dictionaries must lose the same keys, or one language keeps copy
  // the other has already dropped.
  const deadEn = [...EN_KEYS].filter((k) => !read.has(k) && !pinned.has(k)).sort()
  assert.deepEqual(deadEn, dead, 'the same keys are dead in both locales')
})

test('i18n: the panel names an unreachable host and offers a retry', () => {
  // The status poll gives up on a host that stops answering; without copy for
  // that state the panel would sit on "idle" forever, which reads as "nothing
  // to refresh" rather than "I cannot see the host".
  for (const key of ['hostUnavailable', 'hostDown', 'retryPoll']) {
    assert.ok(ZH_KEYS.has(key), `ZH defines ${key}`)
    assert.ok(EN_KEYS.has(key), `EN defines ${key}`)
  }
  assert.match(client, /T\.hostUnavailable/)
  assert.match(client, /T\.retryPoll/)
  assert.match(client, /retryPoll = \(\) =>/)
})

// ── styles referenced vs defined ─────────────────────────────────────────

const cssBlock = (() => {
  const start = client.indexOf('const css = `')
  assert.ok(start > 0, 'the style block exists')
  return client.slice(start, client.indexOf('`', start + 13))
})()


/**
 * The rules a style block actually declares.
 *
 * Comments are stripped first: the prose inside them often names a selector
 * ("the .ogr-x rule …"), and a rule that is only mentioned in a comment
 * styles nothing. Counting those would let a class look defined when it is
 * not — which is exactly how a commented-out rule would sneak through.
 */
function definedClasses(block, prefix) {
  const bare = block.replace(/\/\*[\s\S]*?\*\//g, '')
  return new Set([...bare.matchAll(new RegExp(`\\.(${prefix}-[A-Za-z0-9_-]+)`, 'g'))].map((m) => m[1]))
}

test('css: every ogr-* class the pages use is defined in the style block', () => {
  const defined = new Set([...cssBlock.matchAll(/\.(ogr-[A-Za-z0-9_-]+)/g)].map((m) => m[1]))
  // Data-tone selectors are attributes, not classes; they are checked below.
  const used = new Set([...client.matchAll(/className: '(ogr-[A-Za-z0-9_-]+)'/g)].map((m) => m[1]))
  const missing = [...used].filter((k) => !defined.has(k)).sort()
  assert.deepEqual(missing, [], `classes used but never styled: ${missing.join(', ')}`)
})

test('css: multi-class className lists are checked word by word', () => {
  // A className is a list of rules, not one rule. The sweep above only ever
  // matched a value that is a single ogr-* word, so every element that
  // carries two or more classes ('ogr-session-detail ogr-mono',
  // 'ogr-btn ogr-btn-primary ogr-nvProbe', …)
  // passed unchecked — half the page's styling was invisible to the suite.
  const defined = new Set(definedClasses(cssBlock, 'ogr'))
  const used = new Set()
  const multiWord = new Set()
  for (const match of client.matchAll(/className: '([^']+)'/g)) {
    const words = match[1].split(/\s+/).filter(Boolean)
    if (words.length > 1) multiWord.add(words.join(' '))
    for (const word of words) used.add(word)
  }
  const missing = [...used]
    .filter((k) => k.startsWith('ogr-'))
    .filter((k) => !defined.has(k))
    .sort()
  assert.deepEqual(missing, [], `classes used but never styled: ${missing.join(', ')}`)
  // A commented-out rule must not pass as a definition: this is the shape of
  // the regression the word-by-word sweep exists to catch.
  assert.ok(![...cssBlock.matchAll(/\/\*[\s\S]*?\*\//g)].some((m) => /\.ogr-line\{/.test(m[0])),
    'the log-line rule is a real rule, not a comment')
  // The multi-word case must not be theoretical: these are the elements the
  // old single-token sweep could never reach.
  assert.ok(multiWord.size >= 3, `multi-class elements are swept (${multiWord.size} found)`)
  assert.ok([...multiWord].some((v) => v === 'ogr-session-detail ogr-mono'), 'the session detail line is covered')
  // A sweep that validates nothing would pass silently: the page dresses a
  // few hundred elements in close to a hundred distinct class names.
  assert.ok(used.size >= 60, `the sweep covers the page (${used.size} distinct class names)`)
  // The floor tracks how many distinct multi-class elements the page really
  // has: the probe button moving into the header merged two of them.
})

test('css: the bar chart is styled, and the calendar is gone', () => {
  for (const cls of ['ogr-seg', 'ogr-segBtn', 'ogr-chart', 'ogr-chartCol', 'ogr-chartTrack',
    'ogr-chartFill', 'ogr-chartLabel']) {
    assert.ok(cssBlock.includes(`.${cls}`), `.${cls} is defined`)
  }
  assert.doesNotMatch(cssBlock, /ogr-heat/, 'no calendar rules remain')
  assert.doesNotMatch(client, /monthCells|HeatLegend/, 'no calendar components remain')
})
