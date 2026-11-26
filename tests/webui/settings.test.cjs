const {load} = require('../helpers/runtime.cjs')
const {test} = require('node:test')
const assert = require('node:assert/strict')

function nodes(value, type) {
  if (!value || typeof value !== 'object') return []
  return [...(value.type === type ? [value] : []), ...Object.values(value).flatMap(child => nodes(child, type))]
}

function settingsFixture({
  lateLoaded = false,
  failWrite = false,
  failScope = false,
  applySuccess = true,
  apps = [{packageName: 'com.example.music', appLabel: 'Music'}],
  paths = ['/system/etc/example.xml'],
  pendingApps = [],
  pendingPaths = [],
} = {}) {
  const original = 'nuke_mode=whiteout_only\nmounting_mode=2\nmagic_mount=true\ncurrent_manager=KSU'
  let content = original
  let writes = 0
  let applies = 0
  let lastNukeOptions = null
  let refreshes = 0
  let stateCursor = 0
  let effectCursor = 0
  let pendingEffects = []
  let states = []
  let effects = []
  const messages = []
  const lock = load('src/lib/mutationLock.ts', {})
  const {default: Config} = load('src/lib/Config.ts', {
    '../constant': {PERSIST_DIR: '/persist'}, './utils': {isDev: () => false},
    '../data/config': load('src/data/config.ts', {}),
    './File': {File: {
      read: async () => content, readIfExists: async () => original,
      write: async (_, value) => { if (failWrite) throw new Error('denied'); writes++; content = value },
    }},
  })
  const manager = {
    waitForReady: async () => { if (failScope) throw new Error('root unavailable') },
    nukingAppList: apps,
    pendingApps,
  }
  const jsx = (type, props) => ({type, props})
  const imports = {
    react: {
      useState: initial => { const i = stateCursor++; if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial; return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }] },
      useEffect: (effect, deps) => { const i = effectCursor++; const previous = effects[i]; if (!previous || deps.some((value, index) => value !== previous.deps[index])) pendingEffects.push(() => { previous?.cleanup?.(); effects[i] = {deps, cleanup: effect()} }) },
      useCallback: fn => fn,
    },
    'react/jsx-runtime': {jsx, jsxs: jsx, Fragment: 'Fragment'},
    'react-i18next': {useTranslation: () => ({t: key => key})},
    '../lib/Config': {__esModule: true, default: Config}, '../lib/NukeConfig': {},
    '../lib/AppListContext': {useAppList: () => manager},
    '../components/SnackBar': {default: 'SnackBar', useSnackBar: () => ({state: {}, show: (...args) => messages.push(args), hide() {}})},
    '../lib/Cli': {Cli: {
      isLateLoaded: async () => { if (lateLoaded === null) throw new Error('unknown'); return lateLoaded },
      nuke: async (_show, options) => { applies++; lastNukeOptions = options; return applySuccess },
    }},
    '../constant': {LOCAL_STORAGE_KEY: 'san-'},
    '../assets/telegram.svg?react': {}, '../assets/folder_off.svg?react': {},
    '../lib/mutationLock': lock, '../lib/utils': {isDev: () => false},
    '../lib/uad': {uadSource: {kind: 'none'}, uadReady: async () => ({kind: 'none'})},
    '../hooks/useMutationBusy': {useMutationBusy: lock.mutationBusy},
    '../lib/refreshLists': {refreshLists: async () => { refreshes++ }},
    '../lib/Whiteout': {whiteoutManager: {waitForReady: async () => {}, whiteouts: paths, pendingChanges: pendingPaths}},
  }
  for (const name of ['Header', 'Config', 'SegmentedList', 'LoadError', 'dialog/CreditsDialog', 'dialog/AppReviewDialog', 'dialog/ReviewDialog']) imports[`../components/${name}`] = {__esModule: true, default: name}
  imports['../lib/FileSelector'] = {__esModule: true, default: 'FileSelector'}
  const listeners = new Map()
  const fakeWindow = {
    addEventListener: (name, callback) => {
      const list = listeners.get(name) ?? []
      list.push(callback)
      listeners.set(name, list)
    },
    dispatchEvent: event => {
      for (const callback of listeners.get(event.type) ?? []) callback(event)
    },
  }
  const {default: Settings} = load('src/pages/Settings.tsx', imports, {localStorage: {getItem: () => null}, window: fakeWindow})
  const render = () => {
    stateCursor = 0
    effectCursor = 0
    pendingEffects = []
    const tree = Settings()
    pendingEffects.forEach(effect => effect())
    return tree
  }
  const remount = async () => {
    effects.forEach(item => item?.cleanup?.())
    states = []
    effects = []
    return settle()
  }
  const settle = async () => { render(); await new Promise(resolve => setImmediate(resolve)); render(); await new Promise(resolve => setImmediate(resolve)); return render() }
  const field = key => nodes(render(), 'Config').find(node => node.props.items.some(item => item.key === key))
  const edit = (key, value) => field(key).props.onSave(key, value)
  const saveButton = () => nodes(render(), 'md-filled-button').find(node => node.props.children === 'settings.save_apply')
  const review = () => nodes(render(), 'dialog/ReviewDialog').find(node => node.props.title === 'settings.apply_title')
  const openReview = async () => {
    const button = saveButton()
    assert.ok(button, 'one Save and apply entry point must be available')
    assert.equal(button.props.disabled, false, 'Save and apply must be enabled before opening review')
    button.props.onClick()
    await settle()
    return review()
  }
  return {
    render, remount, settle, field, edit, saveButton, review, openReview, lock, messages,
    emitApplied: () => fakeWindow.dispatchEvent({type: 'san-nuke-applied'}),
    get content() {return content},
    get writes() {return writes},
    get applies() {return applies},
    get lastNukeOptions() {return lastNukeOptions},
    get refreshes() {return refreshes},
  }
}

test('settings edits stay unsaved through review cancellation and tab switch, then save and apply together', async () => {
  const ui = settingsFixture()
  const tree = await ui.settle()
  assert.equal(nodes(tree, 'details').length, 0)
  assert.equal(ui.saveButton().props.disabled, true)
  ui.edit('nuke_mode', 'uninstall_only')
  ui.edit('mounting_mode', 1)
  await ui.settle()
  assert.equal(ui.saveButton().props.disabled, false)
  assert.equal(ui.writes, 0)
  assert.equal(ui.applies, 0)
  await ui.remount()
  assert.equal(ui.field('nuke_mode').props.items.find(item => item.key === 'nuke_mode').value, 'uninstall_only')
  assert.equal(ui.field('mounting_mode').props.items.find(item => item.key === 'mounting_mode').value, 1)
  assert.equal(ui.saveButton().props.disabled, false)
  let review = await ui.openReview()
  assert.equal(review.props.open, true)
  const values = JSON.stringify(review.props.children)
  assert.match(values, /Music/)
  assert.match(values, /com.example.music/)
  assert.match(values, /\/system\/etc\/example.xml/)
  assert.match(values, /review.mode_uninstall_summary/)
  review.props.onClose()
  await ui.settle()
  assert.equal(ui.writes, 0)
  assert.equal(ui.applies, 0)
  review = await ui.openReview()
  await nodes(review.props.actions, 'md-filled-button')[0].props.onClick()
  await ui.settle()
  assert.equal(ui.writes, 1)
  assert.equal(ui.applies, 1)
  assert.equal(ui.lastNukeOptions.configChanged, true)
  assert.match(ui.lastNukeOptions.previousConfig, /nuke_mode=whiteout_only/)
  assert.equal(ui.refreshes, 1)
  assert.match(ui.content, /nuke_mode=uninstall_only\nmounting_mode=1/)
  assert.equal(ui.saveButton().props.disabled, true)
})

test('settings saves without running nuke when no apps, paths or pending changes exist', async () => {
  const ui = settingsFixture({apps: [], paths: []})
  await ui.settle()
  ui.edit('nuke_mode', 'uninstall_only')
  await ui.settle()
  const review = await ui.openReview()
  assert.match(JSON.stringify(review.props.children), /settings.apply_empty/)
  await nodes(review.props.actions, 'md-filled-button')[0].props.onClick()
  await ui.settle()
  assert.equal(ui.writes, 1)
  assert.equal(ui.applies, 0)
  assert.equal(ui.messages.at(-1)[0], 'settings.saved')
  assert.equal(ui.saveButton().props.disabled, true)
})

test('settings still applies via nuke when only pending changes exist and discloses them', async () => {
  const ui = settingsFixture({apps: [], paths: [], pendingApps: [{packageName: 'com.pending', nuked: true}]})
  await ui.settle()
  ui.edit('nuke_mode', 'uninstall_only')
  await ui.settle()
  const review = await ui.openReview()
  assert.match(JSON.stringify(review.props.children), /settings.apply_pending/)
  await nodes(review.props.actions, 'md-filled-button')[0].props.onClick()
  await ui.settle()
  assert.equal(ui.writes, 1)
  assert.equal(ui.applies, 1)
})

test('settings discard reverts unsaved edits and disables Save and apply', async () => {
  const ui = settingsFixture()
  await ui.settle()
  ui.edit('nuke_mode', 'uninstall_only')
  await ui.settle()
  const discard = nodes(ui.render(), 'md-text-button').find(node => node.props.children === 'settings.discard')
  assert.ok(discard)
  discard.props.onClick()
  await ui.settle()
  assert.equal(ui.field('nuke_mode').props.items.find(item => item.key === 'nuke_mode').value, 'whiteout_only')
  assert.equal(ui.saveButton().props.disabled, true)
})

for (const failWrite of [true, false]) {
  test(`settings ${failWrite ? 'write' : 'apply'} failure leaves the form available for retry`, async () => {
    const ui = settingsFixture({failWrite, applySuccess: false})
    await ui.settle()
    ui.edit('nuke_mode', 'uninstall_only')
    const review = await ui.openReview()
    await nodes(review.props.actions, 'md-filled-button')[0].props.onClick()
    await ui.settle()
    assert.equal(ui.writes, failWrite ? 0 : 1)
    assert.equal(ui.applies, failWrite ? 0 : 1)
    if (failWrite) assert.equal(ui.messages.at(-1)[0], 'global.write_error')
    assert.equal(ui.lock.mutationBusy(), false)
    assert.equal(ui.field('nuke_mode').props.items.find(item => item.key === 'nuke_mode').value, 'uninstall_only')
    assert.equal(nodes((await ui.openReview()).props.actions, 'md-filled-button')[0].props.disabled, false)
    if (!failWrite) {
      ui.emitApplied()
      await ui.remount()
      assert.equal(ui.saveButton().props.disabled, true)
    }
  })
}

for (const lateLoaded of [true, null]) {
  test(`settings review warns before applying uninstalls with late-load state ${lateLoaded}`, async () => {
    const ui = settingsFixture({lateLoaded})
    await ui.settle()
    ui.edit('nuke_mode', 'whiteout_uninstall')
    await ui.settle()
    assert.equal(ui.writes, 0)
    const review = await ui.openReview()
    assert.match(JSON.stringify(review.props.children), new RegExp(lateLoaded ? 'config.late_load_warning' : 'config.late_load_unknown'))
    assert.equal(ui.applies, 0)
  })
}

test('settings review cannot apply when affected lists cannot be read', async () => {
  const ui = settingsFixture({failScope: true})
  await ui.settle()
  ui.edit('nuke_mode', 'uninstall_only')
  await ui.settle()
  const review = await ui.openReview()
  assert.equal(nodes(review, 'LoadError')[0].props.message, 'settings.scope_error')
  assert.equal(nodes(review.props.actions, 'md-filled-button')[0].props.disabled, true)
  assert.equal(ui.writes, 0)
  assert.equal(ui.applies, 0)
})

test('settings apply respects another active mutation', async () => {
  const ui = settingsFixture()
  await ui.settle()
  ui.edit('nuke_mode', 'uninstall_only')
  await ui.settle()
  const review = await ui.openReview()
  let release
  const active = ui.lock.runMutation(() => new Promise(resolve => {release = resolve}))
  assert.equal(nodes(ui.review().props.actions, 'md-filled-button')[0].props.disabled, true)
  await nodes(review.props.actions, 'md-filled-button')[0].props.onClick()
  assert.equal(ui.writes, 0)
  assert.equal(ui.applies, 0)
  release()
  await active
})
