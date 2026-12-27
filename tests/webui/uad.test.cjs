const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { load, shellModule, tempDir, runSh, createShellFile, createKsuIo } = require('../helpers/runtime.cjs')

function uadFixture({ downloaded, bundled }) {
  const read = async () => downloaded
  return load('src/lib/uad.ts', {
    '../constant': { PERSIST_DIR: '/persist' },
    './file': { file: { exist: async () => downloaded !== undefined, read, readLarge: read } },
    './shell': shellModule,
    'kernelsu-alt': { exec: async () => ({ errno: 1 }) },
  }, {
    fetch: async () => {
      if (bundled === undefined) throw new Error('no bundle')
      return { ok: true, json: async () => bundled }
    },
  })
}

describe('webui uad list', () => {
  test('prefers downloaded over bundled, and falls back on corrupt downloads', async () => {
    const upstream = JSON.stringify({ 'com.dl': { description: 'From download', removal: 'EXPERT' } })
    const bundled = { 'com.bundled': ['Advanced', 'From bundle'], 'com.blank': ['Recommended', '  '], 'com.gaps': ['Expert', 'First\n\n\nSecond\n \nThird'] }

    const dl = uadFixture({ downloaded: upstream, bundled })
    assert.deepEqual(await dl.loadUad(), { kind: 'downloaded', count: 1, date: null })
    assert.deepEqual(dl.getUad('com.dl'), { removal: 'expert', description: 'From download' })
    assert.deepEqual(dl.getUad('com.bundled'), { removal: 'unknown', description: null })

    for (const corrupt of ['<html>rate limited</html>', '{"com.a":{"description":"missing level"}}']) {
      const fb = uadFixture({ downloaded: corrupt, bundled })
      assert.equal((await fb.loadUad()).kind, 'bundled', corrupt)
      assert.deepEqual(fb.getUad('com.bundled'), { removal: 'advanced', description: 'From bundle' })
      assert.deepEqual(fb.getUad('com.blank'), { removal: 'recommended', description: null })
      assert.deepEqual(fb.getUad('com.gaps'), { removal: 'expert', description: 'First\nSecond\nThird' })
    }

    const none = uadFixture({})
    assert.deepEqual(await none.loadUad(), { kind: 'none', count: 0, date: null })
  })

  for (const [failure, kept] of [['download', true], ['validation', true], ['move', true], [null, false]]) {
    test(kept ? `keeps previous list after failed ${failure}` : 'replaces list after valid download', async t => {
      const dir = tempDir(t, 'san-uad-update-')
      const current = JSON.stringify({ 'com.old': { description: 'old', removal: 'Advanced' } })
      fs.writeFileSync(`${dir}/uad_lists.json`, current)
      const fresh = failure === 'validation' ? '<html>rate limited</html>' : JSON.stringify({ 'com.new': { description: 'new', removal: 'Unsafe' } })
      const download = `curl() { while [ "$1" != "-o" ]; do shift; done; printf '%s' '${fresh}' > "$2"; }`
      const stubs = failure === 'download' ? 'curl() { return 6; }' : failure === 'move' ? `${download}; mv() { return 1; }` : download
      const exec = async script => {
        const result = runSh(`${stubs}\n${script}`)
        return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
      }
      const { updateUad, getUad } = load('src/lib/uad.ts', {
        '../constant': { PERSIST_DIR: dir },
        './file': { file: createShellFile(exec) },
        './shell': shellModule,
        'kernelsu-alt': { exec },
      }, { fetch: async () => ({ ok: false }) })

      const update = updateUad()
      if (kept) await assert.rejects(update)
      else await update
      assert.equal(fs.readFileSync(`${dir}/uad_lists.json`, 'utf8'), kept ? current : fresh)
      assert.deepEqual(fs.readdirSync(dir), ['uad_lists.json'])
      if (!kept) assert.deepEqual(getUad('com.new'), { removal: 'unsafe', description: 'new' })
    })
  }

  test('loads a large list within the 64 KiB shell bridge response limit on both backends', async t => {
    const dir = tempDir(t, 'san-uad-large-')
    const data = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`com.app${i}`, { description: '应用', removal: 'Unsafe' }]))
    fs.writeFileSync(`${dir}/uad_lists.json`, JSON.stringify(data, null, 2))
    const exec = async script => {
      const result = runSh(script, { maxBuffer: 64 * 1024 })
      return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
    }
    for (const file of [createShellFile(exec), createKsuIo()]) {
      const uad = load('src/lib/uad.ts', {
        '../constant': { PERSIST_DIR: dir },
        './file': { file }, './shell': shellModule, 'kernelsu-alt': { exec },
      }, { fetch: async () => ({ ok: false }) })
      assert.equal((await uad.loadUad()).count, 2500)
      assert.equal(uad.getUad('com.app2499').description, '应用')
    }
  })
})
