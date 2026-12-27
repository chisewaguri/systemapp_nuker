const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { load, shellModule, tempDir, runSh, createShellFile, createKsuIo } = require('../helpers/runtime.cjs')

function backupFixture(t, file) {
  const dir = tempDir(t, 'san-backup-')
  const persist = `${dir}/persist`
  fs.mkdirSync(persist)
  let failure = '', injectedError = null
  const exec = async script => {
    if (injectedError) return injectedError
    const result = runSh(`${failure}\n${script}`, { timeout: 10000 })
    return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  const { Cli } = load('src/lib/Cli.ts', {
    'kernelsu-alt': { exec },
    './file': { file: file ?? createShellFile(exec) },
    './shell': shellModule,
    i18next: { t: key => key },
    '../constant': { PERSIST_DIR: persist },
  })
  return { persist, Cli, fail: s => { failure = s }, injectError: e => { injectedError = e } }
}

function restoreAction(Cli) {
  let restore
  const component = () => null
  const jsx = (type, props) => typeof type === 'function' ? type(props) : props.children
  const imports = {
    react: { StrictMode: component, useState: v => [v, () => {}], useEffect: () => {}, useCallback: cb => cb },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    i18next: { t: key => key },
    'react-dom/client': { createRoot: () => ({ render: () => {} }) },
    './lib/Cli': { Cli },
    './lib/AppListContext': { AppListProvider: component, useAppList: () => ({ refresh: async () => {} }) },
    './lib/Whiteout': { whiteoutManager: { refresh: async () => {} } },
    './lib/mutationLock': load('src/lib/mutationLock.ts', {}),
    './lib/navigation': { readPagePath: () => '/' },
    './components/dialog/BackupRestoreDialog': props => { restore = props.onRestore },
    './components/SnackBar': { useSnackBar: () => ({ show: () => {} }) },
  }
  for (const name of ['./lib/i18n', './index.css', './lib/material']) imports[name] = {}
  for (const name of ['./components/Layout', './pages/Home', './pages/Restore', './pages/Whiteout', './pages/Settings']) imports[name] = component
  load('src/main.tsx', imports, { document: { getElementById: () => ({}) } })
  assert.equal(typeof restore, 'function')
  return restore
}

describe('webui backup restore', () => {
  test('keeps backups after failed apply and discards them only after successful retry', async t => {
    const { persist, Cli } = backupFixture(t)
    fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
    fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
    fs.writeFileSync(`${persist}/raw_whiteouts.txt.bak`, '/system/media/saved\n')
    let succeeds = false
    const restore = restoreAction({
      restore: value => Cli.restore(value),
      nuke: async () => {
        assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.saved  Saved\n')
        assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt`, 'utf8'), '/system/media/saved\n')
        assert.equal(await Cli.needRestore(), 'available')
        return succeeds
      },
    })
    await restore()
    assert.equal(await Cli.needRestore(), 'available')
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')

    succeeds = true
    await restore()
    assert.equal(await Cli.needRestore(), 'absent')
    assert.deepEqual(fs.readdirSync(persist).sort(), ['nuke_list.txt', 'raw_whiteouts.txt'])
  })

  test('failed shell or native restore preserves both selection and backup for retry', async t => {
    const sh = backupFixture(t)
    fs.writeFileSync(`${sh.persist}/nuke_list.txt`, 'com.safe  Safe\n')
    fs.writeFileSync(`${sh.persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
    sh.fail('mv() { return 1; }')
    assert.equal(await sh.Cli.restore(), false)
    assert.equal(fs.readFileSync(`${sh.persist}/nuke_list.txt`, 'utf8'), 'com.safe  Safe\n')
    assert.deepEqual(fs.readdirSync(sh.persist).sort(), ['nuke_list.txt', 'nuke_list.txt.bak'])
    sh.fail('')
    assert.equal(await sh.Cli.restore(), true)
    assert.equal(fs.readFileSync(`${sh.persist}/nuke_list.txt`, 'utf8'), 'com.saved  Saved\n')

    let blocked = true
    const ksu = backupFixture(t, createKsuIo({ rename: (src, dst) => blocked ? false : fs.renameSync(src, dst) }))
    fs.writeFileSync(`${ksu.persist}/nuke_list.txt`, 'com.safe\n')
    fs.writeFileSync(`${ksu.persist}/nuke_list.txt.bak`, 'com.saved\n')
    assert.equal(await ksu.Cli.restore(), false)
    assert.equal(fs.readFileSync(`${ksu.persist}/nuke_list.txt`, 'utf8'), 'com.safe\n')
    blocked = false
    assert.equal(await ksu.Cli.restore(), true)
    assert.equal(fs.readFileSync(`${ksu.persist}/nuke_list.txt`, 'utf8'), 'com.saved\n')
    assert.equal(fs.readFileSync(`${ksu.persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved\n')
  })

  test('transient bridge error during backup check aborts restore without losing backups', async t => {
    const { persist, Cli, injectError } = backupFixture(t)
    fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
    fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
    let nukeCalls = 0
    const restore = restoreAction({ restore: v => Cli.restore(v), nuke: async () => { nukeCalls++; return true } })

    for (const err of [{ errno: 1, stdout: '', stderr: '' }, { errno: 126, stdout: '', stderr: 'Permission denied' }]) {
      injectError(err)
      assert.equal(await Cli.needRestore(), 'error')
      await restore()
      assert.equal(nukeCalls, 0)
      assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')
    }
    injectError(null)
    await restore()
    assert.equal(nukeCalls, 1)
    assert.deepEqual(fs.readdirSync(persist), ['nuke_list.txt'])
  })
})
