const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tempDir, runSh, createShellFile, createKsuIo } = require('../helpers/runtime.cjs')

describe('webui file persistence', () => {
  for (const [failure, writes] of [['cp', true], ['cp+write', false], ['mv', false], [null, true]]) {
    test(failure ? `ShellFile.write ${writes ? 'succeeds' : 'keeps original'} when ${failure} fails` : 'ShellFile.write preserves quotes and newlines', async t => {
      const dir = tempDir(t, 'san-write-')
      fs.writeFileSync(`${dir}/state.txt`, 'original\n')
      const stubs = {
        cp: 'cp() { return 1; }',
        mv: 'mv() { return 1; }',
        // Fail only the first printf so the in-place restore can run.
        'cp+write': "cp() { return 1; }; printf() { if [ -z \"$failed\" ]; then failed=1; command printf '%s' partial; return 1; fi; command printf \"$@\"; }",
      }[failure] ?? ''
      const file = createShellFile(async script => {
        const result = runSh(`${stubs}\n${script}`, { cwd: dir })
        return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
      })
      const write = file.write('state.txt', "new 'quoted' $data\nsecond line")
      if (writes) await write
      else await assert.rejects(write)
      assert.equal(fs.readFileSync(`${dir}/state.txt`, 'utf8'), writes ? "new 'quoted' $data\nsecond line\n" : 'original\n')
      assert.deepEqual(fs.readdirSync(dir), ['state.txt'])
    })
  }

  test('KsuIo.write and move keep previous file on rename failure', async t => {
    const dir = tempDir(t, 'san-ksu-save-')
    const file = createKsuIo({ rename: () => false })
    const target = path.join(dir, 'list')
    fs.writeFileSync(target, 'previous')
    await assert.rejects(file.write(target, 'replacement'))
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous')
    assert.deepEqual(fs.readdirSync(dir), ['list'])

    fs.writeFileSync(`${target}.new`, 'replacement')
    await assert.rejects(file.move(`${target}.new`, target))
    assert.equal(fs.readFileSync(target, 'utf8'), 'previous')
  })

  test('both file backends delete files non-recursively and refuse populated directories', async t => {
    const dir = tempDir(t, 'san-del-')
    const sub = `${dir}/populated`
    fs.mkdirSync(sub)
    fs.writeFileSync(`${sub}/keep`, 'safe')
    const shellFile = createShellFile(async script => {
      const result = runSh(script)
      return { errno: result.status, stdout: result.stdout, stderr: result.stderr }
    })
    for (const backend of [shellFile, createKsuIo()]) {
      const f = `${dir}/temp`
      fs.writeFileSync(f, 'x')
      await backend.delete(f)
      assert.ok(!fs.existsSync(f))
      await assert.rejects(backend.delete(sub))
      assert.equal(fs.readFileSync(`${sub}/keep`, 'utf8'), 'safe')
    }
  })
})
