const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { root, load, shell } = require('../helpers/runtime.cjs')

const fileBase = load('src/lib/file/File.ts', {})

async function appsFixture(infos, extraPkgs = [], files = new Map([
  ['/persist/nuke_list.txt', 'com.pending  Pending'],
  ['/persist/nuke_list.txt.old', 'com.restore  Restore'],
])) {
  const { parseNukeLine } = load('src/lib/nukeList.ts', {})
  const pkgs = ['com.pending', 'com.restore', 'com.installed', ...extraPkgs]
  const { default: AppList } = load('src/lib/AppList.ts', {
    'kernelsu-alt': {
      exec: async () => ({ errno: 0, stdout: pkgs.map(pkg => `package:${pkg}`).join('\n'), stderr: '' }),
      pm: {
        support: true,
        version: 1,
        listPackages: async () => pkgs,
        getPackagesInfo: async () => infos ?? pkgs.map(packageName => ({ packageName, appLabel: packageName, isSystem: true, uid: 10000, userId: 0 })),
      },
    },
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: {
      readIfExists: async file => files.get(file) ?? '',
      write: async (file, data) => files.set(file, data),
    } },
    './utils': { isDev: () => false },
    './nukeList': { parseNukeLine },
    './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
  })
  const apps = new AppList()
  await apps.waitForReady()
  return apps
}

async function applyPage(page, apps, selected) {
  const source = fs.readFileSync(path.join(root, `src/pages/${page}.tsx`), 'utf8')
  const handler = page === 'Home' ? 'applyNuke' : 'handleFabClick'
  const body = source.split(`const ${handler} = useCallback(async () => {`)[1]
    .split('}, [appListManager, selected, setSelected, showSnackBar, t])')[0]
  const run = new Function('appListManager', 'selected', 'setSelected', 'runMutation', 'showSnackBar', 't', 'setApps', 'Cli', 'setLoadFailed', 'saveIcons', 'whiteoutManager',
    `return (async () => {${body}})()`)
  let selection = new Set(selected)
  await run(apps, selection, update => { selection = update(selection) }, async task => { await task(); return true },
    () => {}, key => key, () => {}, { nuke: async () => true }, () => {}, async () => {}, { refresh: async () => {} })
  return [...selection]
}

test('Home can remove an app that is pending restoration', async () => {
  const apps = await appsFixture()
  assert.deepEqual(await applyPage('Home', apps, ['com.restore']), [])
  assert.ok(apps.nukedAppList.some(app => app.packageName === 'com.restore'))
})

test('Restore can restore an app that is pending removal', async () => {
  const apps = await appsFixture()
  assert.deepEqual(await applyPage('Restore', apps, ['com.pending']), [])
  assert.ok(apps.systemAppList.some(app => app.packageName === 'com.pending'))
})

test('app actions leave unselected pending work unchanged', async () => {
  const apps = await appsFixture()
  await applyPage('Home', apps, [])
  await applyPage('Restore', apps, [])
  assert.deepEqual(apps.nukedAppList.map(app => app.packageName), ['com.pending'])
})

test('app-list writes preserve a hidden app saved APK path when another app is selected', async () => {
  const files = new Map([
    ['/persist/nuke_list.txt', 'com.hidden /system/app/Hidden/Hidden.apk Hidden'],
    ['/persist/nuke_list.txt.old', 'com.hidden /system/app/Hidden/Hidden.apk Hidden'],
  ])
  const apps = await appsFixture(undefined, [], files)
  apps.setNuke('com.installed', true)
  assert.equal(await apps.write(), true)
  assert.equal(files.get('/persist/nuke_list.txt'), 'com.hidden /system/app/Hidden/Hidden.apk Hidden\ncom.installed  com.installed')
})

test('partial and reordered host metadata preserves each package and searchable label', async () => {
  const apps = await appsFixture([{ packageName: 'com.installed', appLabel: 'Installed', isSystem: true, uid: 10001, userId: 0 }])
  const all = [...apps.systemAppList, ...apps.nukedAppList]
  assert.equal(all.length, 3)
  assert.deepEqual(new Set(all.map(app => app.packageName)), new Set(['com.pending', 'com.restore', 'com.installed']))
  assert.ok(all.every(app => typeof app.appLabel.toLowerCase() === 'string'))
  assert.equal(all.find(app => app.packageName === 'com.installed').appLabel, 'Installed')
})

test('app lists put pending apps first, then sort by app name', async () => {
  const apps = await appsFixture([
    { packageName: 'com.restore', appLabel: 'Zebra', isSystem: true, uid: 10001, userId: 0 },
    { packageName: 'com.installed', appLabel: 'mango', isSystem: true, uid: 10002, userId: 0 },
    { packageName: 'com.a', appLabel: 'Weather 10', isSystem: true, uid: 10003, userId: 0 },
    { packageName: 'com.z', appLabel: 'apple', isSystem: true, uid: 10004, userId: 0 },
    { packageName: 'com.m', appLabel: 'Weather 9', isSystem: true, uid: 10005, userId: 0 },
  ], ['com.a', 'com.z', 'com.m'])
  assert.deepEqual(apps.systemAppList.map(app => app.appLabel), ['Zebra', 'apple', 'mango', 'Weather 9', 'Weather 10'])
})

test('AppList prefers user 0 metadata, ignores PackageInfoError entries, and falls back to shell pm when unsupported', async () => {
  const { parseNukeLine } = load('src/lib/nukeList.ts', {})

  // Native pm with multi-user entries + error entry + malformed legacy empty entry
  const nativeApps = await appsFixture([
    { packageName: 'com.installed', appLabel: 'Work Profile', isSystem: true, uid: 1010050, userId: 10 },
    { packageName: 'com.installed', appLabel: 'Primary User', isSystem: true, uid: 10050, userId: 0 },
    { packageName: 'com.pending', error: 'not found' },
    {},
  ])
  const installed = nativeApps.systemAppList.find(app => app.packageName === 'com.installed')
  assert.equal(installed.appLabel, 'Primary User')
  assert.equal(installed.uid, 10050)
  const pending = nativeApps.nukedAppList.find(app => app.packageName === 'com.pending')
  assert.equal(pending.appLabel, 'com.pending')
  assert.equal(pending.uid, null)

  // Unsupported host (Magisk / older KSU): pm.support === false and no globalThis.ksu.listPackages
  let nativeListCalls = 0
  let shellCommands = []
  const { default: FallbackAppList } = load('src/lib/AppList.ts', {
    'kernelsu-alt': {
      exec: async cmd => {
        shellCommands.push(cmd)
        return { errno: 0, stdout: 'package:com.alpha\npackage:com.alpha\npackage:com.beta\n', stderr: '' }
      },
      pm: {
        support: false,
        version: 0,
        listPackages: async () => { nativeListCalls++; return ['corrupted\nchunk'] },
        getPackagesInfo: async () => { throw new Error('ksu.getPackagesInfo is not available.') },
      },
    },
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: { readIfExists: async () => '', write: async () => {} } },
    './utils': { isDev: () => false },
    './nukeList': { parseNukeLine },
    './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
  })
  const fallback = new FallbackAppList()
  await fallback.waitForReady()
  assert.equal(nativeListCalls, 0)
  assert.deepEqual(shellCommands, ['pm list packages -s'])
  assert.deepEqual(fallback.systemAppList.map(app => app.packageName), ['com.alpha', 'com.beta'])
  assert.equal(fallback.systemAppList[0].uid, null)
  assert.equal(fallback.systemAppList[0].versionName, null)

  // Native pm.support === true but pm.listPackages returns corrupted multi-line chunks or rejects -> falls back to shell pm
  shellCommands = []
  const { default: BrokenNativeAppList } = load('src/lib/AppList.ts', {
    'kernelsu-alt': {
      exec: async cmd => {
        shellCommands.push(cmd)
        return { errno: 0, stdout: 'package:com.recovered\n', stderr: '' }
      },
      pm: {
        support: true,
        version: 1,
        listPackages: async () => ['com.a\ncom.b'],
        getPackagesInfo: async () => [{ packageName: 'com.recovered', appLabel: 'Recovered', isSystem: true, uid: 1000, userId: 0 }],
      },
    },
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: { readIfExists: async () => '', write: async () => {} } },
    './utils': { isDev: () => false },
    './nukeList': { parseNukeLine },
    './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
  })
  const recovered = new BrokenNativeAppList()
  await recovered.waitForReady()
  assert.deepEqual(shellCommands, ['pm list packages -s'])
  assert.deepEqual(recovered.systemAppList.map(app => app.appLabel), ['Recovered'])
})

test('AppList does not hang with real kernelsu-alt when native pm throws and spawn is unavailable', async t => {
  const { parseNukeLine } = load('src/lib/nukeList.ts', {})
  const { pathToFileURL } = require('node:url')
  const prevKsu = globalThis.ksu
  const prevWindow = globalThis.window
  t.after(() => {
    if (prevKsu === undefined) delete globalThis.ksu
    else globalThis.ksu = prevKsu
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  })

  const execCalls = []
  const fakeWindow = {}
  globalThis.window = fakeWindow
  globalThis.ksu = {
    pm: () => ({
      version: () => 1,
      listPackages: () => { throw new Error('native pm boom') },
      getPackagesInfo: () => { throw new Error('native info boom') },
    }),
    spawn: () => { throw new Error('spawn unavailable') },
    exec: (cmd, _opts, cb) => {
      execCalls.push(cmd)
      queueMicrotask(() => fakeWindow[cb]?.(0, 'package:com.fromshell\n', ''))
    },
  }

  const ksuAltPath = path.join(root, 'node_modules/kernelsu-alt/dist/index.mjs')
  const realKsuAlt = await import(`${pathToFileURL(ksuAltPath).href}?case=pm-hang-${Date.now()}`)
  assert.equal(realKsuAlt.pm.support, true)

  const { default: RealBridgeAppList } = load('src/lib/AppList.ts', {
    'kernelsu-alt': realKsuAlt,
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: { readIfExists: async () => '', write: async () => {} } },
    './utils': { isDev: () => false },
    './nukeList': { parseNukeLine },
    './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
  })

  const apps = new RealBridgeAppList()
  await Promise.race([
    apps.waitForReady(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('AppList hung on pm.listPackages')), 2000)),
  ])
  assert.deepEqual(execCalls, ['pm list packages -s'])
  assert.deepEqual(apps.systemAppList.map(app => app.packageName), ['com.fromshell'])
})

test('a slow older AppList refresh cannot overwrite a newer refresh', async () => {
  const { parseNukeLine } = load('src/lib/nukeList.ts', {})
  let call = 0
  let releaseFirst
  const firstGate = new Promise(resolve => { releaseFirst = resolve })
  const { default: AppList } = load('src/lib/AppList.ts', {
    'kernelsu-alt': {
      exec: async () => ({ errno: 0, stdout: '', stderr: '' }),
      pm: {
        support: true,
        version: 1,
        listPackages: async () => {
          const n = ++call
          if (n === 1) {
            await firstGate
            return ['com.stale']
          }
          return ['com.fresh']
        },
        getPackagesInfo: async pkgs => pkgs.map(packageName => ({ packageName, appLabel: packageName, isSystem: true, uid: 1000, userId: 0 })),
      },
    },
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: { readIfExists: async () => '', write: async () => {} } },
    './utils': { isDev: () => false },
    './nukeList': { parseNukeLine },
    './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
  })
  const apps = new AppList()
  const newer = apps.refresh()
  await newer
  releaseFirst()
  await apps.waitForReady()
  assert.deepEqual(apps.systemAppList.map(app => app.packageName), ['com.fresh'])
})

test('backup operations return failure when the host rejects execution', async () => {
  let execCalls = 0
  const exec = async () => { execCalls++; throw new Error('host unavailable') }
  const shellModule = load('src/lib/shell.ts', {})
  const { ShellFile } = load('src/lib/file/ShellFile.ts', {
    'kernelsu-alt': { exec },
    './File': fileBase,
    '../shell': shellModule,
  })
  const { Cli } = load('src/lib/Cli.ts', {
    'kernelsu-alt': { exec },
    './file': { file: new ShellFile() },
    './shell': shellModule,
    i18next: {},
    '../constant': { PERSIST_DIR: '/persist' },
  })
  assert.equal(await Cli.restore(true), false)
  assert.equal(await Cli.restore(false), false)
  assert.equal(await Cli.needRestore(), 'error')
  assert.equal(execCalls, 3)
})

test('native backup-dialog dismissal clears the parent open state', () => {
  const events = new Map()
  const dialog = { addEventListener: (name, callback) => events.set(name, callback), removeEventListener: () => {} }
  let dismissed = 0
  const { default: BackupRestoreDialog } = load('src/components/dialog/BackupRestoreDialog.tsx', {
    react: { useRef: () => ({ current: dialog }), useEffect: effect => effect() },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null },
    'react-dom': {}, 'react-i18next': { useTranslation: () => ({ t: key => key }) },
    '../../hooks/useDialogAnimation': { customizeDialogAnimation: () => {} },
    '../../hooks/useHistory': { useHistory: () => ({ push: () => {}, consume: () => {} }) },
  }, { document: { getElementById: () => null } })
  BackupRestoreDialog({ open: true, onDismiss: () => dismissed++, onDontRestore: () => {}, onRestore: () => {} })
  events.get('closed')()
  assert.equal(dismissed, 1)
})

test('app list filter matches apps by uad-ng removal level and unlisted apps by unknown', () => {
  const levels = { 'com.ok': 'recommended', 'com.risky': 'unsafe' }
  let rendered
  const { default: AppList } = load('src/components/AppList.tsx', {
    react: {
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useCallback: fn => fn,
    },
    'react/jsx-runtime': {
      jsx: (type, props) => { if (props && props.items) rendered = props.items; return null },
      jsxs: (type, props) => { if (props && props.items) rendered = props.items; return null },
      Fragment: 'Fragment',
    },
    'react-i18next': { useTranslation: () => ({ t: key => key }) },
    '../lib/uad': {
      getUad: pkg => ({ removal: levels[pkg] ?? 'unknown', description: null }),
      removalLevels: [{ id: 'recommended', color: 'g' }, { id: 'unsafe', color: 'r' }, { id: 'unknown', color: 'x' }],
    },
    '../hooks/useIconObserver': { useIconObserver: () => ({ current: null }) },
    '../assets/android.svg?react': () => null,
    './dialog/AppInfoDialog': () => null,
    './SegmentedList': props => { rendered = props.items; return null },
  })
  const apps = ['com.ok', 'com.risky', 'com.unlisted'].map(packageName => ({ packageName, appLabel: packageName, pending: false, nuked: false }))
  const visible = selectedCategories => {
    rendered = undefined
    AppList({ apps, selected: new Set(), onToggle: () => {}, searchQuery: '', selectedCategories, emptyMessage: '' })
    return rendered.filter(item => !item.hidden).map(item => item.key)
  }
  assert.deepEqual(visible([]), ['com.ok', 'com.risky', 'com.unlisted'])
  assert.deepEqual(visible(['unsafe']), ['com.risky'])
  assert.deepEqual(visible(['unknown']), ['com.unlisted'])
  assert.deepEqual(visible(['recommended', 'unknown']), ['com.ok', 'com.unlisted'])
})

test('opening a link from a description never runs shell syntax in the url', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-openlink-'))
  const marker = path.join(dir, 'pwned').replace(/\\/g, '/')
  let ran
  const { Cli } = load('src/lib/Cli.ts', {
    'kernelsu-alt': {
      toast: () => {},
      exec: async script => {
        const result = spawnSync(shell, ['-c', `am() { printf '%s\\n' "$@"; }\n${script}`], { encoding: 'utf8' })
        ran = result.stdout
        return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
      },
    },
    './file': { file: {} }, './shell': load('src/lib/shell.ts', {}), 'i18next': {}, '../constant': { PERSIST_DIR: '/persist' },
  }, { setTimeout: fn => fn(), window: { open: () => {} } })
  const url = `https://example.org/a?x=1&y=$(touch ${marker})\`touch ${marker}\`;touch ${marker}`
  Cli.openLink(url)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fs.existsSync(marker), false)
  assert.equal(ran.trim().split('\n').pop(), url)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('icon cache saves at nuke time and serves only data image urls back', async () => {
  const files = new Map()
  const fetched = []
  let createdDir = null
  const { saveIcons, savedIcon } = load('src/lib/iconCache.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: {
      createDirectory: async dir => { createdDir = dir },
      write: async (f, data) => { files.set(f, data) },
      readIfExists: async f => files.get(f) ?? '',
    } },
  }, {
    fetch: async url => { fetched.push(url); return url.endsWith('com.gone') ? { ok: false } : { ok: true, blob: async () => 'blob' } },
    createImageBitmap: async () => 'bitmap',
    document: { createElement: () => ({ getContext: () => ({ drawImage: () => {} }), toDataURL: () => 'data:image/png;base64,AAAA' }) },
    Image: class { decode() { return Promise.reject(new Error('gone')) } },
  })

  await saveIcons(['com.yt', 'com.gone'])
  assert.equal(createdDir, '/persist/icons')
  assert.deepEqual(fetched, ['ksu://icon/com.yt', 'ksu://icon/com.gone'])
  assert.deepEqual([...files.keys()], ['/persist/icons/com.yt'])
  assert.equal(await savedIcon('com.yt'), 'data:image/png;base64,AAAA')
  assert.equal(await savedIcon('com.gone'), null)

  files.set('/persist/icons/com.bad', 'javascript:alert(1)')
  assert.equal(await savedIcon('com.bad'), null)
})

test('icon cache aborts without fetching or encoding when createDirectory fails', async () => {
  let fetched = 0
  let wrote = 0
  let canvasCreated = 0
  const { saveIcons } = load('src/lib/iconCache.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: {
      createDirectory: async () => { throw new Error('mkdir failed') },
      write: async () => { wrote++ },
      readIfExists: async () => '',
    } },
  }, {
    fetch: async () => { fetched++; return { ok: true, blob: async () => 'blob' } },
    createImageBitmap: async () => 'bitmap',
    document: { createElement: () => { canvasCreated++; return { getContext: () => ({ drawImage: () => {} }), toDataURL: () => 'data:image/png;base64,AAAA' } } },
    Image: class { decode() { return Promise.reject(new Error('unused')) } },
  })

  await saveIcons(['com.a', 'com.b'])
  assert.equal(fetched, 0)
  assert.equal(canvasCreated, 0)
  assert.equal(wrote, 0)
})

test('late-load detection distinguishes normal boot from a failed query', async () => {
  for (const [errno, stdout, expected] of [[0, 'late_load: true', true], [0, 'late_load: false', false], [0, '', false], [1, '', null]]) {
    const { Cli } = load('src/lib/Cli.ts', {
      'kernelsu-alt': { exec: async () => ({ errno, stdout, stderr: '' }) },
      './file': { file: {} }, './shell': {}, 'i18next': {}, '../constant': {},
    })
    if (expected === null) await assert.rejects(Cli.isLateLoaded(), /Could not read/)
    else assert.equal(await Cli.isLateLoaded(), expected)
  }
})
test('nuke keeps its last output on disk and still reports stderr', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-nuke-log-')).replace(/\\/g, '/')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persist = `${dir}/persist`
  const run = async (exitCode, persistDir = persist) => {
    const shown = []
    const { Cli } = load('src/lib/Cli.ts', {
      'kernelsu-alt': { exec: async script => {
        const stub = `busybox() { shift 3; echo applied; echo broke >&2; return ${exitCode}; }\n`
        const result = spawnSync(shell, ['-c', stub + script], { encoding: 'utf8' })
        return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
      } },
      './file': { file: {} }, './shell': load('src/lib/shell.ts', {}), i18next: { t: (key, args) => args?.stderr ?? key },
      '../constant': { PERSIST_DIR: persistDir, MOD_DIR: '/mod' },
    })
    const ok = await Cli.nuke((message, success) => shown.push([message, success]))
    return { ok, shown }
  }
  fs.mkdirSync(persist)
  const failed = await run(3)
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.shown, [['broke\n', false]])
  assert.equal(fs.readFileSync(`${persist}/last-nuke.log`, 'utf8'), 'applied\nbroke\n')
  assert.deepEqual(fs.readdirSync(persist), ['last-nuke.log'])
  assert.equal((await run(0)).ok, true)
  assert.equal(fs.readFileSync(`${persist}/last-nuke.log`, 'utf8'), 'applied\nbroke\n')
  assert.equal((await run(0, `${dir}/missing`)).ok, true)
})
test('overlapping nukes keep their own output', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-nuke-race-')).replace(/\\/g, '/')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const { spawn } = require('node:child_process')
  const run = (name, delay) => {
    const marker = name === 'slow' ? 'Uninstall only mode' : name
    const { Cli } = load('src/lib/Cli.ts', {
      'kernelsu-alt': { exec: script => new Promise(resolve => {
        const stub = `busybox() { sleep ${delay}; echo '${marker}'; echo ${name}-err >&2; }\n`
        const child = spawn(shell, ['-c', stub + script])
        let stdout = '', stderr = ''
        child.stdout.on('data', data => { stdout += data })
        child.stderr.on('data', data => { stderr += data })
        child.on('close', errno => resolve({ errno, stdout, stderr }))
      }) },
      './file': { file: {} }, './shell': load('src/lib/shell.ts', {}), i18next: { t: key => key },
      '../constant': { PERSIST_DIR: dir, MOD_DIR: '/mod' },
    })
    let out
    return Cli.nuke(message => { out = message }).then(() => out)
  }
  const [slow] = await Promise.all([run('slow', 0.6), run('fast', 0.1)])
  assert.equal(slow, 'nuke.success_no_reboot')
  assert.match(fs.readFileSync(`${dir}/last-nuke.log`, 'utf8'), /^Uninstall only mode\nslow-err\n$/)
  assert.deepEqual(fs.readdirSync(dir), ['last-nuke.log'])
})
test('page view state survives a remount, including writes after unmount', () => {
  const react = { useCallback: fn => fn, useState: init => [init(), () => {}] }
  const { usePageState } = load('src/hooks/usePageState.ts', { react })
  const [, setQuery] = usePageState('home:query', '')
  setQuery('camera')
  setQuery(prev => prev + ' app')
  assert.equal(usePageState('home:query', '')[0], 'camera app')
  assert.equal(usePageState('restore:query', '')[0], '')
  // an apply that finishes after its page unmounted still clears the saved selection
  const [, setSelected] = usePageState('restore:selection', new Set(['com.a', 'com.b']))
  setSelected(prev => new Set([...prev].filter(pkg => pkg !== 'com.a')))
  assert.deepEqual([...usePageState('restore:selection', new Set())[0]], ['com.b'])
})

test('config export reports write errors and import deduplicates with one list read', async () => {
  const shown = []
  let writesFail = true
  let systemReads = 0
  const nuked = []
  const { NukeConfig } = load('src/lib/NukeConfig.ts', {
    i18next: { t: (key, args) => (args ? `${key}:${JSON.stringify(args)}` : key) },
    '../constant': { MOD_ID: 'system_app_nuker', NUKE_CONFIG_VERSION: 2 },
    './file': { file: { write: async () => { if (writesFail) throw new Error('disk full') } } },
    './AppList': {},
    './Cli': { Cli: { nuke: async () => true } },
    './mutationLock': load('src/lib/mutationLock.ts', {}),
    './Whiteout': { whiteoutManager: { refresh: async () => {} } },
  })
  const fakeAppList = {
    nukingAppList: [{ packageName: 'com.a', appLabel: 'A' }],
    get systemAppList() {
      systemReads++
      return [
        { packageName: 'com.a', nuked: false },
        { packageName: 'com.b', nuked: false },
      ]
    },
    setNuke: pkg => nuked.push(pkg),
    write: async () => true,
    refresh: async () => {},
  }
  await NukeConfig.export(fakeAppList, (msg, ok = true) => shown.push([msg, ok]))
  assert.deepEqual(shown, [['global.write_error', false]])

  shown.length = 0
  const payload = JSON.stringify({ metadata: { modId: 'system_app_nuker', version: 2, timestamp: '1' }, packages: ['com.a', 'com.a', 'com.b'] })
  await NukeConfig.handleImport(payload, fakeAppList, (msg, ok = true) => shown.push([msg, ok]))
  assert.equal(systemReads, 1)
  assert.deepEqual(nuked, ['com.a', 'com.b'])
  assert.deepEqual(shown, [['nuke_config.import_success:{"count":2}', true]])
})

test('icon observer does not re-observe failed icons across rerenders', async () => {
  let effectCallbacks = []
  let observerCallback
  let observedCount = 0
  const { useIconObserver } = load('src/hooks/useIconObserver.ts', {
    react: {
      useRef: init => ({ current: init }),
      useCallback: fn => fn,
      useEffect: fn => { effectCallbacks.push(fn) },
    },
    '../lib/iconCache': { savedIcon: async () => null },
  }, {
    IntersectionObserver: class {
      constructor(cb) { observerCallback = cb }
      observe() { observedCount++ }
      unobserve() {}
      disconnect() {}
    },
  })
  const img = {
    dataset: { package: 'com.missing' },
    style: {},
    classList: { contains: () => false, add: () => {} },
    parentElement: { querySelector: () => ({ style: {} }) },
  }
  const el = { querySelector: () => img }
  const container = { querySelectorAll: () => [el] }
  const ref = useIconObserver()
  ref.current = container
  for (const fn of effectCallbacks) fn()
  assert.equal(observedCount, 1)
  observerCallback([{ isIntersecting: true, target: el }])
  img.onerror()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(img.dataset.iconState, 'failed')
  // simulate rerender effect running again
  effectCallbacks[1]()
  assert.equal(observedCount, 1)
})
