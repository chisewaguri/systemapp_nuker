const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { load, shell } = require('../helpers/runtime.cjs')

const fileBase = load('src/lib/file/File.ts', {})

function backupFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-backup-')).replace(/\\/g, '/')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persist = `${dir}/persist`
  fs.mkdirSync(persist)
  let failure = ''
  const exec = async script => {
    const result = spawnSync(shell, ['-c', `${failure}\n${script}`], { encoding: 'utf8', timeout: 10000 })
    if (result.error) throw result.error
    return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
  }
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
    i18next: { t: key => key },
    '../constant': { PERSIST_DIR: persist },
  })
  return { persist, Cli, fail: script => { failure = script } }
}

function ksuBackupFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-backup-ksu-')).replace(/\\/g, '/')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persist = `${dir}/persist`
  fs.mkdirSync(persist)
  let failRename = false
  let failDelete = false
  const openIn = new Map()
  const openOut = new Map()
  let seq = 0
  const io = {
    support: true,
    version: 1,
    File: filePath => ({
      exists: () => fs.existsSync(filePath),
      isSymlink: () => false,
      isDirectory: () => fs.existsSync(filePath) && fs.statSync(filePath).isDirectory(),
      isFile: () => fs.existsSync(filePath) && fs.statSync(filePath).isFile(),
      delete: () => {
        if (failDelete) return false
        try { fs.unlinkSync(filePath); return true } catch { return false }
      },
      deleteRecursive: () => {
        throw new Error('unexpected recursive delete')
      },
      mkdirs: () => { fs.mkdirSync(filePath, { recursive: true }); return true },
      renameTo: target => {
        if (failRename) return false
        fs.renameSync(filePath, target)
        return true
      },
    }),
    FileInputStream: () => ({
      open: filePath => {
        const id = `in:${++seq}`
        openIn.set(id, { buf: fs.readFileSync(filePath), offset: 0 })
        return id
      },
      read: (id, maxBytes = 32768) => {
        const state = openIn.get(id)
        if (!state || state.offset >= state.buf.length) return ''
        const slice = state.buf.subarray(state.offset, state.offset + maxBytes)
        state.offset += slice.length
        return slice.toString('base64')
      },
      close: id => openIn.delete(id),
    }),
    FileOutputStream: () => ({
      open: filePath => {
        const id = `out:${++seq}`
        fs.writeFileSync(filePath, Buffer.alloc(0))
        openOut.set(id, filePath)
        return id
      },
      write: (id, base64) => {
        fs.appendFileSync(openOut.get(id), Buffer.from(base64, 'base64'))
        return true
      },
      flush: () => true,
      close: id => openOut.delete(id),
    }),
  }
  const { KsuIo } = load('src/lib/file/KsuIo.ts', { 'kernelsu-alt': { io }, './File': fileBase })
  const shellModule = load('src/lib/shell.ts', {})
  const { Cli } = load('src/lib/Cli.ts', {
    'kernelsu-alt': { exec: async () => { throw new Error('unexpected shell exec') } },
    './file': { file: new KsuIo() },
    './shell': shellModule,
    i18next: { t: key => key },
    '../constant': { PERSIST_DIR: persist },
  })
  return {
    persist,
    Cli,
    setFailRename: v => { failRename = v },
    setFailDelete: v => { failDelete = v },
  }
}

function restoreAction(Cli) {
  let restore
  const component = () => null
  const dialog = props => { restore = props.onRestore }
  const jsx = (type, props) => typeof type === 'function' ? type(props) : props.children
  const imports = {
    react: {
      StrictMode: component, useState: value => [value, () => {}],
      useEffect: () => {}, useCallback: callback => callback,
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    i18next: { t: key => key },
    'react-dom/client': { createRoot: () => ({ render: () => {} }) },
    './lib/Cli': { Cli },
    './lib/AppListContext': { AppListProvider: component, useAppList: () => ({ refresh: async () => {} }) },
    './lib/Whiteout': { whiteoutManager: { refresh: async () => {} } },
    './lib/mutationLock': load('src/lib/mutationLock.ts', {}),
    './lib/navigation': { readPagePath: () => '/' },
    './components/dialog/BackupRestoreDialog': dialog,
    './components/SnackBar': { useSnackBar: () => ({ show: () => {} }) },
  }
  for (const name of ['./lib/i18n', './index.css', './lib/material']) imports[name] = {}
  for (const name of ['./components/Layout', './pages/Home', './pages/Restore', './pages/Whiteout', './pages/Settings']) {
    imports[name] = component
  }
  load('src/main.tsx', imports, { document: { getElementById: () => ({}) } })
  assert.equal(typeof restore, 'function')
  return restore
}

test('restoring backups keeps them available until explicitly discarded', async t => {
  const { persist, Cli } = backupFixture(t)
  fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
  fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
  fs.writeFileSync(`${persist}/raw_whiteouts.txt.bak`, '/system/media/saved\n')
  assert.equal(await Cli.needRestore(), 'available')
  assert.equal(await Cli.restore(), true)
  for (const [name, expected] of [['nuke_list.txt', 'com.saved  Saved\n'], ['raw_whiteouts.txt', '/system/media/saved\n']]) {
    assert.equal(fs.readFileSync(`${persist}/${name}`, 'utf8'), expected)
    assert.equal(fs.readFileSync(`${persist}/${name}.bak`, 'utf8'), expected)
  }
  assert.equal(await Cli.needRestore(), 'available')
  assert.equal(await Cli.restore(false), true)
  assert.equal(await Cli.needRestore(), 'absent')
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.saved  Saved\n')
  assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt`, 'utf8'), '/system/media/saved\n')
  assert.deepEqual(fs.readdirSync(persist).sort(), ['nuke_list.txt', 'raw_whiteouts.txt'])
})

test('WebUI keeps backups after failed apply and discards them after successful retry', async t => {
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
  assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt.bak`, 'utf8'), '/system/media/saved\n')

  succeeds = true
  await restore()
  assert.equal(await Cli.needRestore(), 'absent')
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.saved  Saved\n')
  assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt`, 'utf8'), '/system/media/saved\n')
  assert.deepEqual(fs.readdirSync(persist).sort(), ['nuke_list.txt', 'raw_whiteouts.txt'])
})

for (const operation of ['cp', 'mv']) {
  test(`failed backup ${operation} preserves the current selection and permits retry`, async t => {
    const { persist, Cli, fail } = backupFixture(t)
    fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
    fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
    fail(`${operation}() { return 1; }`)
    assert.equal(await Cli.restore(), false)
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.safe  Safe\n')
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')
    assert.deepEqual(fs.readdirSync(persist).sort(), ['nuke_list.txt', 'nuke_list.txt.bak'])
    fail('')
    assert.equal(await Cli.needRestore(), 'available')
    assert.equal(await Cli.restore(), true)
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.saved  Saved\n')
  })
}

test('failed backup discard reports failure and keeps the backup for retry', async t => {
  const { persist, Cli, fail } = backupFixture(t)
  fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
  fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
  fail('rm() { return 1; }')
  assert.equal(await Cli.restore(false), false)
  assert.equal(await Cli.needRestore(), 'available')
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')
  fail('')
  assert.equal(await Cli.restore(false), true)
  assert.equal(await Cli.needRestore(), 'absent')
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.safe  Safe\n')
})

test('KsuIo-backed restore keeps backups on failed nuke and failed rename, without shell forks', async t => {
  const { persist, Cli, setFailRename, setFailDelete } = ksuBackupFixture(t)
  fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
  fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')
  fs.writeFileSync(`${persist}/raw_whiteouts.txt.bak`, '/system/media/saved\n')

  setFailRename(true)
  assert.equal(await Cli.restore(true), false)
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.safe  Safe\n')
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')
  assert.deepEqual(fs.readdirSync(persist).sort(), ['nuke_list.txt', 'nuke_list.txt.bak', 'raw_whiteouts.txt.bak'])
  setFailRename(false)

  let succeeds = false
  const restore = restoreAction({
    restore: value => Cli.restore(value),
    nuke: async () => {
      assert.equal(await Cli.needRestore(), 'available')
      return succeeds
    },
  })
  await restore()
  assert.equal(await Cli.needRestore(), 'available')
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')

  setFailDelete(true)
  succeeds = true
  await restore()
  assert.equal(await Cli.needRestore(), 'available')

  setFailDelete(false)
  await restore()
  assert.equal(await Cli.needRestore(), 'absent')
  assert.deepEqual(fs.readdirSync(persist).sort(), ['nuke_list.txt', 'raw_whiteouts.txt'])
})

test('transient shell execution error during backup check fails restore without losing backups', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-backup-err-')).replace(/\\/g, '/')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persist = `${dir}/persist`
  fs.mkdirSync(persist)
  fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.safe  Safe\n')
  fs.writeFileSync(`${persist}/nuke_list.txt.bak`, 'com.saved  Saved\n')

  let injectedError = { errno: 126, stdout: '', stderr: 'cannot execute' }
  const exec = async script => {
    if (injectedError && script.includes('[ -f ')) {
      return injectedError
    }
    const result = spawnSync(shell, ['-c', script], { encoding: 'utf8', timeout: 10000 })
    if (result.error) throw result.error
    return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
  }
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
    i18next: { t: key => key },
    '../constant': { PERSIST_DIR: persist },
  })

  let nukeCalls = 0
  const restore = restoreAction({
    restore: value => Cli.restore(value),
    nuke: async () => { nukeCalls++; return true },
  })

  for (const err of [
    { errno: 126, stdout: '', stderr: 'cannot execute' },
    { errno: 1, stdout: '', stderr: 'Permission denied' },
    { errno: 1, stdout: '', stderr: '' },
  ]) {
    injectedError = err
    assert.equal(await Cli.needRestore(), 'error')
    assert.equal(await Cli.restore(true), false)
    await restore()
    assert.equal(nukeCalls, 0)
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.safe  Safe\n')
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), 'com.saved  Saved\n')
  }

  injectedError = null
  assert.equal(await Cli.needRestore(), 'available')
  await restore()
  assert.equal(nukeCalls, 1)
  assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.saved  Saved\n')
  assert.deepEqual(fs.readdirSync(persist), ['nuke_list.txt'])
})
