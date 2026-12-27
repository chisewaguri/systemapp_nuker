const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { load, shell } = require('../helpers/runtime.cjs')

const fileBase = load('src/lib/file/File.ts', {})
const UAD_DOWNLOADED = '/persist/uad_lists.json'

// answers the sed range reads ShellFile.readLarge uses for big files, everything else gets `other`
function sedExec(read, other = { errno: 0, stdout: '', stderr: '' }) {
  return async script => {
    const range = script.match(/^sed -n '(\d+),(\d+)p' '(.*)'$/)
    if (!range) return other
    const lines = read(range[3]).split('\n')
    if (lines.at(-1) === '') lines.pop()
    const part = lines.slice(Number(range[1]) - 1, Number(range[2]))
    return { errno: 0, stdout: part.length ? `${part.join('\n')}\n` : '', stderr: '' }
  }
}

function makeShellFile(exec) {
  const { ShellFile } = load('src/lib/file/ShellFile.ts', {
    './File': fileBase,
    '../shell': load('src/lib/shell.ts', {}),
    'kernelsu-alt': { exec },
  })
  return new ShellFile()
}

function uadFixture({ downloaded, bundled }) {
  const fetched = []
  const exec = sedExec(file => (file === UAD_DOWNLOADED ? downloaded ?? '' : ''))
  const shellFile = makeShellFile(async script => {
    if (script === `if [ -e '${UAD_DOWNLOADED}' ]; then printf 1; else printf 0; fi`) {
      return { errno: 0, stdout: downloaded !== undefined ? '1' : '0', stderr: '' }
    }
    return exec(script)
  })
  const mod = load('src/lib/uad.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: shellFile },
    './shell': { shellQuote: value => `'${value}'` },
    'kernelsu-alt': { exec },
  }, {
    fetch: async url => {
      fetched.push(url)
      if (bundled === undefined) throw new Error('no bundle')
      return { ok: true, json: async () => bundled }
    },
  })
  return { ...mod, fetched }
}

test('uad trim keeps level and description and rejects lists that are not uad shaped', () => {
  const { trimUad } = uadFixture({})
  assert.deepEqual(trimUad({
    'com.a': { list: 'Oem', description: ' A app.\n', removal: 'Recommended', dependencies: [] },
    'com.b': { description: '', removal: 'Unsafe' },
  }), { 'com.a': ['Recommended', 'A app.'], 'com.b': ['Unsafe', ''] })
  for (const bad of [[], {}, 'html', null, { 'com.a': { description: 'x' } }, { 'com.a': 'x' }]) {
    assert.equal(trimUad(bad), null, JSON.stringify(bad))
  }
})

test('uad removal levels map case-insensitively and unknown values fall back to unknown', () => {
  const { toRemoval } = uadFixture({})
  assert.equal(toRemoval('Recommended'), 'recommended')
  assert.equal(toRemoval('UNSAFE'), 'unsafe')
  assert.equal(toRemoval('Experimental'), 'unknown')
  assert.equal(toRemoval(''), 'unknown')
})

test('uad loads the downloaded copy first, then the bundle, then nothing', async () => {
  const upstream = JSON.stringify({ 'com.dl': { description: 'From download', removal: 'Expert' } })
  const bundled = { 'com.bundled': ['Advanced', 'From bundle'], 'com.blank': ['Recommended', '  '], 'com.gaps': ['Expert', 'First\n\n\nSecond\n \nThird'] }

  const dl = uadFixture({ downloaded: upstream, bundled })
  assert.deepEqual(await dl.loadUad(), { kind: 'downloaded', count: 1, date: null })
  assert.deepEqual(dl.getUad('com.dl'), { removal: 'expert', description: 'From download' })
  assert.deepEqual(dl.getUad('com.bundled'), { removal: 'unknown', description: null })

  for (const corrupt of ['<html>rate limited</html>', '[]', '{}']) {
    const fb = uadFixture({ downloaded: corrupt, bundled })
    assert.equal((await fb.loadUad()).kind, 'bundled', corrupt)
    assert.deepEqual(fb.getUad('com.bundled'), { removal: 'advanced', description: 'From bundle' })
    assert.deepEqual(fb.getUad('com.blank'), { removal: 'recommended', description: null })
    assert.deepEqual(fb.getUad('com.gaps'), { removal: 'expert', description: 'First\nSecond\nThird' })
  }

  const none = uadFixture({})
  assert.deepEqual(await none.loadUad(), { kind: 'none', count: 0, date: null })
  assert.deepEqual(none.getUad('com.anything'), { removal: 'unknown', description: null })
})

for (const [failure, kept] of [['download', true], ['notuad', true], ['move', true], [null, false]]) {
  test(`uad update ${kept ? 'keeps the current list' : 'replaces the list'} on ${failure ?? 'no'} failure and leaves no temp file`, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-uad-update-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const persist = dir.replace(/\\/g, '/')
    const current = JSON.stringify({ 'com.old': { description: 'old', removal: 'Advanced' } })
    fs.writeFileSync(path.join(dir, 'uad_lists.json'), current)
    const fresh = failure === 'notuad' ? '<html>rate limited</html>' : JSON.stringify({ 'com.new': { description: 'new', removal: 'Unsafe' } })
    const stubs = {
      download: 'curl() { echo "curl: (6) could not resolve host" >&2; return 6; }',
      notuad: `curl() { while [ "$1" != "-o" ]; do shift; done; printf '%s' '${fresh}' > "$2"; }`,
      move: `curl() { while [ "$1" != "-o" ]; do shift; done; printf '%s' '${fresh}' > "$2"; }; mv() { return 1; }`,
    }[failure] ?? `curl() { while [ "$1" != "-o" ]; do shift; done; printf '%s' '${fresh}' > "$2"; }`
    const exec = async script => {
      const result = spawnSync(shell, ['-c', `${stubs}\n${script}`], { encoding: 'utf8' })
      if (result.error) throw result.error
      return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    const shellFile = makeShellFile(exec)
    const { updateUad, getUad } = load('src/lib/uad.ts', {
      '../constant': { PERSIST_DIR: persist },
      './file': { file: shellFile },
      './shell': { shellQuote: value => `'${value.replaceAll("'", "'\\''")}'` },
      'kernelsu-alt': { exec },
    }, { fetch: async () => ({ ok: false }) })

    const update = updateUad()
    if (kept) await assert.rejects(update)
    else await update
    assert.equal(fs.readFileSync(path.join(dir, 'uad_lists.json'), 'utf8'), kept ? current : fresh)
    assert.deepEqual(fs.readdirSync(dir), ['uad_lists.json'])
    if (!kept) assert.deepEqual(getUad('com.new'), { removal: 'unsafe', description: 'new' })
  })
}

test('uad update cleanup preserves a populated uad_lists.json.new directory', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-uad-dir-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const persist = dir.replace(/\\/g, '/')
  const tempDir = path.join(dir, 'uad_lists.json.new')
  fs.mkdirSync(tempDir)
  fs.writeFileSync(path.join(tempDir, 'keep.txt'), 'preserve me')

  const exec = async script => {
    const stub = 'curl() { echo "curl: failed" >&2; return 23; }'
    const result = spawnSync(shell, ['-c', `${stub}\n${script}`], { encoding: 'utf8' })
    if (result.error) throw result.error
    return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  const shellFile = makeShellFile(exec)
  const { updateUad } = load('src/lib/uad.ts', {
    '../constant': { PERSIST_DIR: persist },
    './file': { file: shellFile },
    './shell': { shellQuote: value => `'${value.replaceAll("'", "'\\''")}'` },
    'kernelsu-alt': { exec },
  }, { fetch: async () => ({ ok: false }) })

  await assert.rejects(updateUad())
  assert.equal(fs.readFileSync(path.join(tempDir, 'keep.txt'), 'utf8'), 'preserve me')
})

test('uad reads downloaded lists via chunked sed on ShellFile and native stream on KsuIo', async () => {
  const payload = JSON.stringify({ 'com.fast': { description: 'Fast', removal: 'Recommended' } })

  // ShellFile path: must use sed ranges, never cat
  const shellCommands = []
  const shellExec = async script => {
    shellCommands.push(script)
    if (script === `if [ -e '${UAD_DOWNLOADED}' ]; then printf 1; else printf 0; fi`) return { errno: 0, stdout: '1', stderr: '' }
    if (script.startsWith('date -r ')) return { errno: 0, stdout: '2026-10-30\n', stderr: '' }
    return sedExec(() => payload)(script)
  }
  const uadShell = load('src/lib/uad.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: makeShellFile(shellExec) },
    './shell': { shellQuote: value => `'${value}'` },
    'kernelsu-alt': { exec: shellExec },
  }, { fetch: async () => ({ ok: false }) })
  assert.deepEqual(await uadShell.loadUad(), { kind: 'downloaded', count: 1, date: '2026-10-30' })
  assert.ok(shellCommands.some(cmd => cmd.startsWith('sed -n ')))
  assert.equal(shellCommands.some(cmd => cmd.startsWith('cat ')), false)

  // KsuIo path: must read via native FileInputStream, never sed or cat
  const ksuExecCommands = []
  let readCalled = 0
  const buf = Buffer.from(payload, 'utf8')
  const io = {
    support: true,
    version: 1,
    File: p => ({
      exists: () => p === UAD_DOWNLOADED,
      isSymlink: () => false,
      isFile: () => p === UAD_DOWNLOADED,
    }),
    FileInputStream: () => {
      let offset = 0
      return {
        open: p => (p === UAD_DOWNLOADED ? 's1' : ''),
        read: (_id, maxBytes = 32768) => {
          readCalled++
          if (offset >= buf.length) return ''
          const slice = buf.subarray(offset, offset + maxBytes)
          offset += slice.length
          return slice.toString('base64')
        },
        close: () => true,
      }
    },
  }
  const { KsuIo } = load('src/lib/file/KsuIo.ts', { 'kernelsu-alt': { io }, './File': fileBase })
  const uadKsu = load('src/lib/uad.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: new KsuIo() },
    './shell': { shellQuote: value => `'${value}'` },
    'kernelsu-alt': {
      exec: async script => {
        ksuExecCommands.push(script)
        return { errno: 0, stdout: '2026-10-30\n', stderr: '' }
      },
    },
  }, { fetch: async () => ({ ok: false }) })
  assert.deepEqual(await uadKsu.loadUad(), { kind: 'downloaded', count: 1, date: '2026-10-30' })
  assert.ok(readCalled >= 1)
  assert.equal(ksuExecCommands.some(cmd => cmd.startsWith('sed ') || cmd.startsWith('cat ')), false)
})

test('a slow older uad load cannot overwrite a newer one', async () => {
  let downloaded = ''
  let releaseBundle
  const bundleGate = new Promise(resolve => { releaseBundle = resolve })
  const exec = sedExec(() => downloaded, { errno: 0, stdout: '2026-10-02\n', stderr: '' })
  const shellFile = makeShellFile(async script => {
    if (script === `if [ -e '${UAD_DOWNLOADED}' ]; then printf 1; else printf 0; fi`) {
      return { errno: 0, stdout: downloaded !== '' ? '1' : '0', stderr: '' }
    }
    return exec(script)
  })
  const { loadUad, uadReady, getUad } = load('src/lib/uad.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: shellFile },
    './shell': { shellQuote: value => `'${value}'` },
    'kernelsu-alt': { exec },
  }, {
    fetch: async () => {
      await bundleGate
      return { ok: true, json: async () => ({ 'com.a': ['Recommended', 'bundled'] }) }
    },
  })

  const startup = loadUad()
  downloaded = JSON.stringify({ 'com.a': { description: 'fresh', removal: 'Unsafe' } })
  assert.equal((await loadUad()).kind, 'downloaded')
  releaseBundle()
  await startup

  assert.deepEqual(getUad('com.a'), { removal: 'unsafe', description: 'fresh' })
  assert.equal((await uadReady()).kind, 'downloaded')
  assert.equal((await startup).kind, 'downloaded')
})
