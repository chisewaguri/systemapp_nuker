const { test } = require('node:test')
const assert = require('node:assert/strict')
const { load } = require('../helpers/runtime.cjs')

const fileBase = load('src/lib/file/File.ts', {})

function createMemoryIo(opts = {}) {
  const files = new Map()
  const dirs = new Set()
  const operations = []
  let streamSeq = 0
  const inStreams = new Map()
  const outStreams = new Map()

  const io = {
    support: true,
    version: 1,
    File: filePath => ({
      exists: () => files.has(filePath) || dirs.has(filePath),
      isSymlink: () => opts.symlinks?.has(filePath) ?? false,
      isDirectory: () => dirs.has(filePath),
      isFile: () => files.has(filePath),
      length: () => {
        if (opts.overrideLength) return opts.overrideLength(filePath, files.get(filePath)?.length ?? 0)
        return files.get(filePath)?.length ?? 0
      },
      delete: () => {
        operations.push(['delete', filePath])
        if (opts.failDelete?.(filePath)) return false
        return files.delete(filePath) || (opts.symlinks?.delete(filePath) ?? false) || dirs.delete(filePath)
      },
      deleteRecursive: () => {
        operations.push(['deleteRecursive', filePath])
        if (opts.failDelete?.(filePath)) return false
        return files.delete(filePath) || dirs.delete(filePath)
      },
      mkdirs: () => {
        operations.push(['mkdirs', filePath])
        if (opts.failMkdirs?.(filePath)) return false
        dirs.add(filePath)
        return true
      },
      renameTo: target => {
        operations.push(['renameTo', filePath, target])
        if (opts.throwRename?.(filePath, target)) throw new Error('rename exploded')
        if (opts.failRename?.(filePath, target)) return false
        if (!files.has(filePath)) return false
        files.set(target, files.get(filePath))
        files.delete(filePath)
        return true
      },
    }),
    FileInputStream: () => ({
      open: filePath => {
        operations.push(['in.open', filePath])
        if (opts.failInOpen?.(filePath) || !files.has(filePath)) return ''
        const id = `in:${++streamSeq}`
        inStreams.set(id, { path: filePath, offset: 0, reads: 0 })
        return id
      },
      read: (id, maxBytes = 32768) => {
        const state = inStreams.get(id)
        if (!state) throw new Error(`unknown input stream ${id}`)
        state.reads++
        if (opts.throwRead?.(state.path, state.reads)) throw new Error('disk read failure')
        if (opts.corruptRead?.(state.path, state.reads)) return '!!!not-base64!!!'
        if (opts.onRead) opts.onRead(state.path, state.reads, files)
        const buf = files.get(state.path) ?? Buffer.alloc(0)
        const chunkSize = opts.readChunkSize ? Math.min(maxBytes, opts.readChunkSize) : maxBytes
        if (state.offset >= buf.length) return ''
        const slice = buf.subarray(state.offset, state.offset + chunkSize)
        state.offset += slice.length
        return slice.toString('base64')
      },
      close: id => {
        operations.push(['in.close', id])
        inStreams.delete(id)
        if (opts.throwInClose) throw new Error('in.close exploded')
        return !opts.failInClose
      },
    }),
    FileOutputStream: () => ({
      open: (filePath, append = false) => {
        operations.push(['out.open', filePath, append])
        if (opts.failOutOpen?.(filePath)) return ''
        const id = `out:${++streamSeq}`
        const initial = append && files.has(filePath) ? Buffer.from(files.get(filePath)) : Buffer.alloc(0)
        files.set(filePath, initial)
        outStreams.set(id, { path: filePath, chunks: [initial], writes: 0 })
        return id
      },
      write: (id, base64) => {
        const state = outStreams.get(id)
        if (!state) throw new Error(`unknown output stream ${id}`)
        state.writes++
        if (opts.failWrite?.(state.path, state.writes)) return false
        const decoded = Buffer.from(base64, 'base64')
        state.chunks.push(decoded)
        files.set(state.path, Buffer.concat(state.chunks))
        return true
      },
      flush: id => {
        const state = outStreams.get(id)
        if (!state) return false
        if (opts.failFlush?.(state.path)) return false
        return true
      },
      close: id => {
        operations.push(['out.close', id])
        outStreams.delete(id)
        if (opts.throwOutClose) throw new Error('out.close exploded')
        return !opts.failOutClose
      },
    }),
  }

  return {
    io,
    files,
    dirs,
    operations,
    setText: (p, text) => files.set(p, Buffer.from(text, 'utf8')),
    getText: p => files.get(p)?.toString('utf8'),
  }
}

function loadKsuIo(io) {
  const { KsuIo } = load('src/lib/file/KsuIo.ts', {
    'kernelsu-alt': { io },
    './File': fileBase,
  })
  return new KsuIo()
}

test('selected file implementation uses KsuIo when io.support is true and ShellFile otherwise', () => {
  const supported = load('src/lib/file/index.ts', {
    'kernelsu-alt': { io: { support: true } },
    './KsuIo': { KsuIo: class KsuIo {} },
    './ShellFile': { ShellFile: class ShellFile {} },
  })
  assert.equal(supported.file.constructor.name, 'KsuIo')

  const unsupported = load('src/lib/file/index.ts', {
    'kernelsu-alt': { io: { support: false } },
    './KsuIo': { KsuIo: class KsuIo {} },
    './ShellFile': { ShellFile: class ShellFile {} },
  })
  assert.equal(unsupported.file.constructor.name, 'ShellFile')
})

test('KsuIo.write writes multi-chunk UTF-8 via temp file and atomically renames without deleting target first', async () => {
  const mem = createMemoryIo()
  const fs = loadKsuIo(mem.io)
  mem.setText('/persist/config', 'old\n')

  const payload = '你好🚀'.repeat(6000) // > 40 KiB, spans multiple 32 KiB and 8 KiB sub-chunks
  await fs.write('/persist/config', `  ${payload}  `)

  assert.equal(mem.getText('/persist/config'), `${payload}\n`)
  assert.deepEqual([...mem.files.keys()], ['/persist/config'])
  assert.equal(mem.operations.some(([op, p]) => (op === 'delete' || op === 'deleteRecursive') && p === '/persist/config'), false)
  const renameOp = mem.operations.find(([op]) => op === 'renameTo')
  assert.ok(renameOp)
  assert.match(renameOp[1], /^\/persist\/config\.tmp\.\d+$/)
  assert.equal(renameOp[2], '/persist/config')
})

test('KsuIo.write preserves original target and removes temp file when renameTo returns false or throws', async () => {
  for (const mode of ['false', 'throw']) {
    const mem = createMemoryIo(mode === 'false' ? { failRename: () => true } : { throwRename: () => true })
    const fs = loadKsuIo(mem.io)
    mem.setText('/persist/nuke_list.txt', 'com.keep  Keep\n')

    await assert.rejects(fs.write('/persist/nuke_list.txt', 'com.new  New'))
    assert.equal(mem.getText('/persist/nuke_list.txt'), 'com.keep  Keep\n')
    assert.deepEqual([...mem.files.keys()], ['/persist/nuke_list.txt'])
    assert.equal(mem.operations.some(([op, p]) => op === 'delete' && p === '/persist/nuke_list.txt'), false)
  }
})

test('KsuIo.write preserves write/flush error when close fails and removes temp file', async () => {
  const mem = createMemoryIo({ failWrite: () => true, failOutClose: true })
  const fs = loadKsuIo(mem.io)
  mem.setText('/persist/config', 'original\n')

  await assert.rejects(fs.write('/persist/config', 'updated'), /File\.write failed: \/persist\/config\.tmp\.\d+$/)
  assert.equal(mem.getText('/persist/config'), 'original\n')
  assert.deepEqual([...mem.files.keys()], ['/persist/config'])

  const memCloseOnly = createMemoryIo({ failOutClose: true })
  const fsCloseOnly = loadKsuIo(memCloseOnly.io)
  memCloseOnly.setText('/persist/config', 'original\n')
  await assert.rejects(fsCloseOnly.write('/persist/config', 'updated'), /File\.write failed to close/)
  assert.equal(memCloseOnly.getText('/persist/config'), 'original\n')
  assert.deepEqual([...memCloseOnly.files.keys()], ['/persist/config'])
})

test('KsuIo.move renames directly without deleting dst first and preserves dst on failure', async () => {
  const memOk = createMemoryIo()
  const fsOk = loadKsuIo(memOk.io)
  memOk.setText('/persist/uad_lists.json', 'old')
  memOk.setText('/persist/uad_lists.json.new', 'new')
  await fsOk.move('/persist/uad_lists.json.new', '/persist/uad_lists.json')
  assert.equal(memOk.getText('/persist/uad_lists.json'), 'new')
  assert.deepEqual([...memOk.files.keys()], ['/persist/uad_lists.json'])
  assert.equal(memOk.operations.some(([op, p]) => (op === 'delete' || op === 'deleteRecursive') && p === '/persist/uad_lists.json'), false)

  const memFail = createMemoryIo({ failRename: () => true })
  const fsFail = loadKsuIo(memFail.io)
  memFail.setText('/persist/uad_lists.json', 'old')
  memFail.setText('/persist/uad_lists.json.new', 'new')
  await assert.rejects(fsFail.move('/persist/uad_lists.json.new', '/persist/uad_lists.json'), /File\.move failed/)
  assert.equal(memFail.getText('/persist/uad_lists.json'), 'old')
  assert.equal(memFail.getText('/persist/uad_lists.json.new'), 'new')
})

test('KsuIo.copy preserves exact raw bytes and source, and preserves dst on rename failure', async () => {
  const raw = '  leading spaces and emoji 🎯\nsecond line  \n'
  const mem = createMemoryIo({ readChunkSize: 7 })
  const fs = loadKsuIo(mem.io)
  mem.setText('/persist/nuke_list.txt.bak', raw)
  mem.setText('/persist/nuke_list.txt', 'current\n')

  await fs.copy('/persist/nuke_list.txt.bak', '/persist/nuke_list.txt')
  assert.equal(mem.getText('/persist/nuke_list.txt'), raw)
  assert.equal(mem.getText('/persist/nuke_list.txt.bak'), raw)
  assert.deepEqual([...mem.files.keys()].sort(), ['/persist/nuke_list.txt', '/persist/nuke_list.txt.bak'])

  const memFail = createMemoryIo({ failRename: () => true })
  const fsFail = loadKsuIo(memFail.io)
  memFail.setText('/persist/nuke_list.txt.bak', raw)
  memFail.setText('/persist/nuke_list.txt', 'current\n')
  await assert.rejects(fsFail.copy('/persist/nuke_list.txt.bak', '/persist/nuke_list.txt'), /File\.copy failed to move/)
  assert.equal(memFail.getText('/persist/nuke_list.txt'), 'current\n')
  assert.equal(memFail.getText('/persist/nuke_list.txt.bak'), raw)
  assert.deepEqual([...memFail.files.keys()].sort(), ['/persist/nuke_list.txt', '/persist/nuke_list.txt.bak'])
})

test('KsuIo.read and readLarge handle growing files past initial length and split multi-byte UTF-8', async () => {
  const prefix = 'start-你好世界-'
  const appended = 'appended-🚀-tail\n'
  let grew = false
  const mem = createMemoryIo({
    // Force a tiny chunk size (5 bytes) so multi-byte UTF-8 sequences split across chunk boundaries
    readChunkSize: 5,
    // Report an artificially smaller initial length (0 / stale) to prove read loops until EOF
    overrideLength: () => 4,
    onRead: (filePath, reads, files) => {
      if (!grew && reads === 2) {
        grew = true
        files.set(filePath, Buffer.concat([files.get(filePath), Buffer.from(appended, 'utf8')]))
      }
    },
  })
  const fs = loadKsuIo(mem.io)
  mem.setText('/persist/growing.txt', prefix)

  assert.equal(await fs.read('/persist/growing.txt'), prefix + appended)

  // Empty file reads cleanly as empty string
  mem.setText('/persist/empty.txt', '')
  assert.equal(await fs.read('/persist/empty.txt'), '')
  assert.equal(await fs.readLarge('/persist/growing.txt'), prefix + appended)
})

test('KsuIo.read does not mask read errors when close fails and reports close failure on clean read', async () => {
  const memMasked = createMemoryIo({ throwRead: () => true, failInClose: true })
  const fsMasked = loadKsuIo(memMasked.io)
  memMasked.setText('/persist/data', 'hello')
  await assert.rejects(fsMasked.read('/persist/data'), /disk read failure/)

  const memThrowClose = createMemoryIo({ throwRead: () => true, throwInClose: true })
  const fsThrowClose = loadKsuIo(memThrowClose.io)
  memThrowClose.setText('/persist/data', 'hello')
  await assert.rejects(fsThrowClose.read('/persist/data'), /disk read failure/)

  const memCloseFail = createMemoryIo({ failInClose: true })
  const fsCloseFail = loadKsuIo(memCloseFail.io)
  memCloseFail.setText('/persist/data', 'hello')
  await assert.rejects(fsCloseFail.read('/persist/data'), /File\.read failed to close/)
})

test('KsuIo.readIfExists returns empty string for absent file and reads existing file', async () => {
  const mem = createMemoryIo()
  const fs = loadKsuIo(mem.io)
  assert.equal(await fs.readIfExists('/persist/missing'), '')
  mem.setText('/persist/present', 'hello\n')
  assert.equal(await fs.readIfExists('/persist/present'), 'hello\n')
})

test('KsuIo.delete deletes files and symlinks non-recursively and refuses directories', async () => {
  const symlinks = new Set(['/persist/dir-link'])
  const mem = createMemoryIo({ symlinks })
  const fs = loadKsuIo(mem.io)
  mem.setText('/persist/temp', 'data')
  mem.dirs.add('/persist/empty-dir')
  mem.dirs.add('/persist/populated-dir')
  mem.setText('/persist/populated-dir/keep', 'important')

  await fs.delete('/persist/missing')
  await fs.delete('/persist/temp')
  assert.equal(mem.files.has('/persist/temp'), false)

  // Symlink (even if flagged as directory) is unlinked without touching target dirs
  mem.dirs.add('/persist/dir-link')
  await fs.delete('/persist/dir-link')
  assert.equal(symlinks.has('/persist/dir-link'), false)

  await assert.rejects(fs.delete('/persist/empty-dir'), /is a directory/)
  assert.equal(mem.dirs.has('/persist/empty-dir'), true)

  await assert.rejects(fs.delete('/persist/populated-dir'), /is a directory/)
  assert.equal(mem.dirs.has('/persist/populated-dir'), true)
  assert.equal(mem.getText('/persist/populated-dir/keep'), 'important')
  assert.equal(mem.operations.some(([op]) => op === 'deleteRecursive'), false)
})

test('ShellFile path checks distinguish absence from bridge errors and delete uses rm -f', async () => {
  const commands = []
  let nextResult = { errno: 0, stdout: '1', stderr: '' }
  const { ShellFile } = load('src/lib/file/ShellFile.ts', {
    'kernelsu-alt': {
      exec: async cmd => {
        commands.push(cmd)
        return nextResult
      },
    },
    './File': fileBase,
    '../shell': load('src/lib/shell.ts', {}),
  })
  const sf = new ShellFile()

  for (const method of ['exist', 'isFile', 'isDirectory']) {
    nextResult = { errno: 0, stdout: '1', stderr: '' }
    assert.equal(await sf[method]('/persist/a'), true)

    nextResult = { errno: 0, stdout: '0', stderr: '' }
    assert.equal(await sf[method]('/persist/a'), false)

    nextResult = { errno: 1, stdout: '', stderr: 'Permission denied' }
    await assert.rejects(sf[method]('/persist/a'), /failed \(1\)/)

    nextResult = { errno: 1, stdout: '', stderr: '' }
    await assert.rejects(sf[method]('/persist/a'), /failed \(1\)/)

    nextResult = { errno: 126, stdout: '', stderr: 'Permission denied' }
    await assert.rejects(sf[method]('/persist/a'), /failed \(126\)/)

    nextResult = { errno: 0, stdout: '', stderr: '' }
    await assert.rejects(sf[method]('/persist/a'), /failed \(0\)/)
  }

  commands.length = 0
  nextResult = { errno: 0, stdout: '', stderr: '' }
  await sf.delete('/persist/uad_lists.json.new')
  assert.deepEqual(commands, ["rm -f '/persist/uad_lists.json.new'"])
})
