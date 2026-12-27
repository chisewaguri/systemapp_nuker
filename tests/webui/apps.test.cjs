const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { root, load, shellModule, tempDir, runSh } = require('../helpers/runtime.cjs')

async function appsFixture(infos, files = new Map([
  ['/persist/nuke_list.txt', 'com.pending  Pending'],
  ['/persist/nuke_list.txt.old', 'com.restore  Restore'],
])) {
  const { parseNukeLine } = load('src/lib/nukeList.ts', {})
  const pkgs = ['com.pending', 'com.restore', 'com.installed']
  const { default: AppList } = load('src/lib/AppList.ts', {
    'kernelsu-alt': {
      exec: async () => ({ errno: 0, stdout: pkgs.map(p => `package:${p}`).join('\n'), stderr: '' }),
      pm: {
        support: true, version: 1, listPackages: async () => pkgs,
        getPackagesInfo: async () => infos ?? pkgs.map(packageName => ({ packageName, appLabel: packageName, isSystem: true, uid: 10000, userId: 0 })),
      },
    },
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: { readIfExists: async f => files.get(f) ?? '', write: async (f, d) => files.set(f, d) } },
    './utils': { isDev: () => false },
    './nukeList': { parseNukeLine },
    './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
  })
  const apps = new AppList()
  await apps.waitForReady()
  return apps
}

describe('webui AppList', () => {
  test('writes preserve a hidden app saved APK path when another app is selected', async () => {
    const files = new Map([
      ['/persist/nuke_list.txt', 'com.hidden /system/app/Hidden/Hidden.apk Hidden'],
      ['/persist/nuke_list.txt.old', 'com.hidden /system/app/Hidden/Hidden.apk Hidden'],
    ])
    const apps = await appsFixture(undefined, files)
    apps.setNuke('com.installed', true)
    assert.equal(await apps.write(), true)
    assert.equal(files.get('/persist/nuke_list.txt'), 'com.hidden /system/app/Hidden/Hidden.apk Hidden\ncom.installed  com.installed')
  })

  test('prefers user 0 metadata and tolerates missing or error entries', async () => {
    const apps = await appsFixture([
      { packageName: 'com.installed', appLabel: 'Work', isSystem: true, uid: 1010050, userId: 10 },
      { packageName: 'com.installed', appLabel: 'Primary', isSystem: true, uid: 10050, userId: 0 },
      { packageName: 'com.pending', error: 'not found' },
      {},
    ])
    assert.deepEqual(apps.systemAppList.map(a => a.packageName).sort(), ['com.installed', 'com.restore'])
    assert.equal(apps.systemAppList.find(a => a.packageName === 'com.installed').appLabel, 'Primary')
    assert.equal(apps.nukedAppList.find(a => a.packageName === 'com.pending').uid, null)
  })

  test('falls back to shell pm without hanging when real kernelsu-alt pm and spawn fail', { timeout: 2000 }, async t => {
    const { parseNukeLine } = load('src/lib/nukeList.ts', {})
    const [prevKsu, prevWin] = [globalThis.ksu, globalThis.window]
    t.after(() => {
      if (prevKsu === undefined) delete globalThis.ksu; else globalThis.ksu = prevKsu
      if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin
    })
    const fakeWin = {}
    globalThis.window = fakeWin
    globalThis.ksu = {
      pm: () => ({ version: () => 1, listPackages: () => { throw new Error('pm boom') }, getPackagesInfo: () => { throw new Error('info boom') } }),
      spawn: () => { throw new Error('no spawn') },
      exec: (_cmd, _o, cb) => { queueMicrotask(() => fakeWin[cb]?.(0, 'package:com.alpha\npackage:com.alpha\n', '')) },
    }
    const realKsu = await import(`${pathToFileURL(path.join(root, 'node_modules/kernelsu-alt/dist/index.mjs')).href}?t=${Date.now()}`)
    const { default: AppList } = load('src/lib/AppList.ts', {
      'kernelsu-alt': realKsu, '../constant': { PERSIST_DIR: '/persist' },
      './file': { file: { readIfExists: async () => '', write: async () => {} } },
      './utils': { isDev: () => false }, './nukeList': { parseNukeLine },
      './uad': { loadUad: async () => ({ kind: 'none', count: 0, date: null }) },
    })
    const apps = new AppList()
    await apps.waitForReady()
    assert.deepEqual(apps.systemAppList.map(a => a.packageName), ['com.alpha'])
  })
})

describe('webui Cli safety', () => {
  test('openLink neutralizes shell syntax in untrusted URLs', async t => {
    const dir = tempDir(t, 'san-openlink-')
    const marker = `${dir}/pwned`
    let ran
    const { Cli } = load('src/lib/Cli.ts', {
      'kernelsu-alt': {
        toast: () => {},
        exec: async script => {
          const result = runSh(`am() { printf '%s\\n' "$@"; }\n${script}`)
          ran = result.stdout
          return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
        },
      },
      './file': { file: {} }, './shell': shellModule, i18next: {}, '../constant': { PERSIST_DIR: '/persist' },
    }, { setTimeout: fn => fn(), window: { open: () => {} } })
    const url = `https://example.org/a?x=1&y=$(touch ${marker})\`touch ${marker}\`;touch ${marker}`
    Cli.openLink(url)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fs.existsSync(marker), false)
    assert.equal(ran.trim().split('\n').pop(), url)
  })

  test('nuke saves stdout and stderr to last-nuke.log and preserves exit reporting', async t => {
    const dir = tempDir(t, 'san-nuke-log-')
    const persist = `${dir}/persist`
    fs.mkdirSync(persist)
    const run = async (exitCode, persistDir = persist) => {
      const shown = []
      const { Cli } = load('src/lib/Cli.ts', {
        'kernelsu-alt': {
          exec: async script => {
            const result = runSh(`busybox() { shift 3; echo applied; echo broke >&2; return ${exitCode}; }\n${script}`)
            return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
          },
        },
        './file': { file: {} }, './shell': shellModule, i18next: { t: (k, a) => a?.stderr ?? k },
        '../constant': { PERSIST_DIR: persistDir, MOD_DIR: '/mod' },
      })
      return { ok: await Cli.nuke((msg, ok) => shown.push([msg, ok])), shown }
    }
    const failed = await run(3)
    assert.equal(failed.ok, false)
    assert.deepEqual(failed.shown, [['broke\n', false]])
    assert.equal(fs.readFileSync(`${persist}/last-nuke.log`, 'utf8'), 'applied\nbroke\n')
    assert.deepEqual(fs.readdirSync(persist), ['last-nuke.log'])
    assert.equal((await run(0, `${dir}/missing`)).ok, true)
  })
})
