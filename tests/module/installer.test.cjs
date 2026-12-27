const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { root, shell, load, binPath, writeStub } = require('../helpers/runtime.cjs')

function runShellAsync(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stdout, stderr }))
  })
}

describe('module installer', () => {
  test('upgrades legacy configs and lists without losing saved state', async () => {
    const installer = fs.readFileSync(path.join(root, '../module/customize.sh'), 'utf8')
    const template = fs.readFileSync(path.join(root, '../module/config.sh'), 'utf8')
    const configData = load('src/data/config.ts', {})
    const cases = [
      [null, false, false, 'whiteout_uninstall', false],
      [null, true, false, 'whiteout_uninstall', false],
      [null, true, true, 'whiteout_only', false],
      ['', true, true, 'whiteout_uninstall', false],
      ['uninstall_only_mode=true', true, true, 'uninstall_only', false],
      ['disable_only_mode=true', true, true, 'uninstall_only', false],
      ['nuke_mode=whiteout_only', true, true, 'whiteout_only', false],
      ['uninstall_only_mode=true', false, false, 'uninstall_only', true],
    ]
    await Promise.all(cases.map(async ([oldConfig, late, metamodule, expected, fail]) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'san-upgrade-')).replaceAll('\\', '/')
      try {
        const persist = `${dir}/data/adb/system_app_nuker`
        const mod = `${dir}/module`
        for (const d of [persist, mod, `${dir}/bin`, `${dir}/mnt`, `${dir}/tmp`]) fs.mkdirSync(d, { recursive: true })
        if (metamodule) {
          fs.mkdirSync(`${dir}/data/adb/metamodule`)
          fs.writeFileSync(`${dir}/data/adb/metamodule/module.prop`, 'id=test')
        }
        const json = JSON.stringify([{ package_name: 'com.saved', app_path: '/system/app/Saved/Saved.apk', app_name: 'Saved app' }], null, 2)
        fs.writeFileSync(`${persist}/nuke_list.json`, json)
        if (oldConfig !== null) fs.writeFileSync(`${persist}/config.sh`, oldConfig)
        fs.writeFileSync(`${persist}/nuke_list.txt.boot`, 'known good')
        fs.writeFileSync(`${mod}/nuke.sh`, `#!/bin/sh\ncat "$CONFIG_FILE" > "${dir}/seen-config"\ncat "$REMOVE_LIST" > "${dir}/seen-list"\nexit ${fail ? 1 : 0}\n`)
        for (const cmd of ['busybox', 'sleep', 'clear']) writeStub(`${dir}/bin`, cmd, 'exit 0')
        fs.writeFileSync(`${dir}/installer.sh`, installer.replaceAll('/data/adb', `${dir}/data/adb`).replaceAll('/mnt', `${dir}/mnt`))

        const run = () => {
          fs.writeFileSync(`${mod}/config.sh`, template)
          return runShellAsync(`
PATH="${binPath(`${dir}/bin`)}:$PATH"
export PATH TMPDIR='${dir}/tmp' MODPATH='${mod}' KSU=true KSU_VER_CODE=30000 KSU_LATE_LOAD=${late ? 1 : 0} KSU_HAS_HOT_INSTALL=true
abort() { echo "$*" >&2; exit 1; }
set_perm() { return 0; }
. '${dir}/installer.sh'
`)
        }

        const result = await run()
        assert.equal(result.status, fail ? 1 : 0, result.stderr)
        assert.match(fs.readFileSync(`${dir}/seen-config`, 'utf8'), new RegExp(`^nuke_mode=${expected}$`, 'm'))
        assert.equal(fs.readFileSync(`${dir}/seen-list`, 'utf8'), 'com.saved /system/app/Saved/Saved.apk Saved app\n')
        assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.boot`, 'utf8'), 'known good')

        if (fail) {
          assert.equal(fs.readFileSync(`${persist}/config.sh`, 'utf8'), oldConfig)
          assert.equal(fs.readFileSync(`${persist}/nuke_list.json`, 'utf8'), json)
          assert.ok(!fs.existsSync(`${persist}/nuke_list.txt`))
          return
        }

        assert.ok(!fs.existsSync(`${persist}/nuke_list.json`))
        const saved = fs.readFileSync(`${persist}/config.sh`, 'utf8')
        const { default: Config } = load('src/lib/Config.ts', {
          '../constant': { PERSIST_DIR: persist },
          './file': { file: { read: async () => saved } },
          '../data/config': configData,
          './utils': { isDev: () => false },
        })
        const config = new Config()
        await config.read()
        assert.equal(config.config.find(item => item.key === 'nuke_mode').value, expected)
        assert.equal((await run()).status, 0)
        assert.equal(fs.readFileSync(`${persist}/config.sh`, 'utf8'), saved)
        assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.saved /system/app/Saved/Saved.apk Saved app\n')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    }))
  })
})
