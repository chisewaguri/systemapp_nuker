const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { root, tempDir, binPath, writeStub, runSh } = require('../helpers/runtime.cjs')

function serviceFixture(t) {
  const dir = tempDir(t, 'san-service-')
  const persist = `${dir}/persist`, mod = `${dir}/module`
  for (const d of [persist, mod, `${dir}/bin`]) fs.mkdirSync(d)
  fs.writeFileSync(`${mod}/module.prop`, 'description=test\n')
  fs.writeFileSync(`${persist}/nuke_list.txt.old`, '')
  writeStub(`${dir}/bin`, 'getprop', 'echo 1')
  fs.writeFileSync(`${mod}/service.sh`, fs.readFileSync(path.join(root, '../module/service.sh'), 'utf8')
    .replace('MODDIR="/data/adb/modules/system_app_nuker"', `MODDIR="${mod}"`)
    .replace('PERSIST_DIR="/data/adb/system_app_nuker"', `PERSIST_DIR="${persist}"`))
  const run = () => {
    const result = runSh(`PATH="${binPath(`${dir}/bin`)}:$PATH" sh '${mod}/service.sh'`)
    assert.equal(result.status, 0, result.stderr)
  }
  return { dir, persist, run }
}

describe('post-fs-data bootloop recovery', () => {
  for (const bootBaseline of [null, '']) {
    test(`rolls back then wipes on a second loop with ${bootBaseline === null ? 'legacy' : 'empty'} baseline`, t => {
      const dir = tempDir(t, 'san-loop-')
      const persist = `${dir}/data/adb/system_app_nuker`
      const mod = `${dir}/data/adb/modules/system_app_nuker`
      for (const d of [`${dir}/bin`, persist, `${mod}/system/app/Old`, `${mod}/system/app/New`, `${mod}/system/product/overlay`]) fs.mkdirSync(d, { recursive: true })
      fs.copyFileSync(path.join(root, '../module/post-fs-data.sh'), `${mod}/post-fs-data.sh`)
      fs.writeFileSync(`${mod}/module.prop`, 'description=x\n')
      fs.writeFileSync(`${persist}/nuke_list.txt.old`, 'com.old /system/app/Old/Old.apk Old\n')
      fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.old /system/app/Old/Old.apk Old\ncom.new /system/app/New/New.apk New\ncom.ov /product/overlay/Ov.apk Ov\n')
      if (bootBaseline !== null) {
        fs.writeFileSync(`${persist}/nuke_list.txt.boot`, bootBaseline)
        fs.writeFileSync(`${persist}/raw_whiteouts.txt.boot`, '')
        fs.copyFileSync(`${persist}/nuke_list.txt`, `${persist}/nuke_list.txt.old`)
      }
      fs.writeFileSync(`${persist}/raw_whiteouts.txt`, '/system/media/bootanim.zip\n')
      // Char devices cannot be created unprivileged; find reports marked files as whiteouts.
      for (const w of ['system/app/Old/Old.apk.w', 'system/app/New/New.apk.w', 'system/product/overlay/Ov.apk.w']) fs.writeFileSync(`${mod}/${w}`, '')
      writeStub(`${dir}/bin`, 'find', '/usr/bin/find "$1" -name "*.w" | sed "s/\\.w$//; s|/[^/]*\\.apk$||; s|/Ov$|/Ov.apk|"')
      writeStub(`${dir}/bin`, 'rm', 'for a; do case "$a" in -*) ;; *) /usr/bin/rm -rf "$a" "$a".w "$a"/*.apk.w ;; esac; done')
      for (const name of ['stop', 'reboot']) writeStub(`${dir}/bin`, name, `echo ${name} >> "${dir}/calls"`)
      const boot = () => runSh(`PATH="${binPath(`${dir}/bin`)}:$PATH" SAN_TEST_ROOT="${dir}" sh "${mod}/post-fs-data.sh"`)

      fs.writeFileSync(`${persist}/count.sh`, 'BOOTCOUNT=1\n')
      boot()
      assert.equal(fs.existsSync(`${mod}/system/app/Old/Old.apk.w`), bootBaseline !== '', 'only last good whiteouts kept')
      assert.ok(!fs.existsSync(`${mod}/system/app/New/New.apk.w`), 'new app whiteout dropped')
      assert.ok(!fs.existsSync(`${mod}/system/product/overlay/Ov.apk.w`), 'new overlay whiteout dropped')
      assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), bootBaseline ?? 'com.old /system/app/Old/Old.apk Old\n')
      assert.ok(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8').includes('com.new'))
      assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt`, 'utf8'), '')
      assert.equal(fs.readFileSync(`${persist}/count.sh`, 'utf8').trim(), 'BOOTCOUNT=0')
      assert.ok(!fs.existsSync(`${mod}/disable`))

      fs.writeFileSync(`${persist}/count.sh`, 'BOOTCOUNT=1\n')
      boot()
      assert.ok(!fs.existsSync(`${mod}/system`), 'second loop wipes every whiteout')
      assert.ok(fs.existsSync(`${mod}/disable`))
      assert.equal(fs.readFileSync(`${persist}/count.sh`, 'utf8').trim(), 'BOOTCOUNT=-1')
      assert.equal(fs.readFileSync(`${dir}/calls`, 'utf8'), 'stop\nreboot\nstop\nreboot\n')
    })
  }

  test('retains packages across failed package-restrictions.xml repairs until repair succeeds', t => {
    const dir = tempDir(t, 'san-repair-')
    const persist = `${dir}/data/adb/system_app_nuker`, mod = `${dir}/module`
    const xml = `${dir}/data/system/users/0/package-restrictions.xml`
    for (const d of [persist, mod, `${dir}/bin`, path.dirname(xml)]) fs.mkdirSync(d, { recursive: true })
    fs.writeFileSync(`${mod}/module.prop`, 'description=test\n')
    fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.new /system/app/New/New.apk New\n')
    fs.writeFileSync(`${persist}/nuke_list.txt.boot`, '')
    fs.writeFileSync(`${persist}/config.sh`, 'mounting_mode=0')
    fs.writeFileSync(xml, 'ABXfake')
    fs.writeFileSync(`${mod}/post-fs-data.sh`, fs.readFileSync(path.join(root, '../module/post-fs-data.sh'), 'utf8').replaceAll('/dev/kmsg', `${dir}/kmsg`))
    for (const name of ['stop', 'reboot']) writeStub(`${dir}/bin`, name, 'exit 0')
    writeStub(`${dir}/bin`, 'abx2xml', `echo attempt >> '${dir}/attempts'\nexit 1`)
    const run = () => {
      fs.writeFileSync(`${persist}/count.sh`, 'BOOTCOUNT=1\n')
      assert.equal(runSh(`PATH="${binPath(`${dir}/bin`)}:$PATH" SAN_TEST_ROOT='${dir}' sh '${mod}/post-fs-data.sh'`).status, 0)
    }

    for (let i = 0; i < 3; i++) {
      run()
      assert.ok(!fs.existsSync(`${mod}/disable`))
      assert.match(fs.readFileSync(`${persist}/nuke_list.txt.bak`, 'utf8'), /com.new/)
    }
    assert.equal(fs.readFileSync(`${dir}/attempts`, 'utf8'), 'attempt\nattempt\nattempt\n')
    writeStub(`${dir}/bin`, 'chcon', 'exit 0')
    fs.writeFileSync(xml, '<pkg name="com.new" inst="false" />\n<pkg name="com.other" inst="false" />\n')
    run()
    assert.equal(fs.readFileSync(xml, 'utf8'), '<pkg name="com.new" />\n<pkg name="com.other" inst="false" />\n')
    assert.ok(fs.existsSync(`${mod}/disable`))
  })
})

describe('service & module uninstall recovery', () => {
  test('successful boot refreshes rollback snapshots without recording visible whiteout_only apps', t => {
    const { dir, persist, run } = serviceFixture(t)
    fs.writeFileSync(`${persist}/config.sh`, 'nuke_mode=whiteout_only')
    fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.hidden /system/app/Hidden/Hidden.apk Hidden\ncom.updated /system/app/Updated/Updated.apk Updated\ncom.pathless  Pathless\n')
    fs.writeFileSync(`${persist}/raw_whiteouts.txt`, '/system/media/test')
    writeStub(`${dir}/bin`, 'pm', `case "$1 $2" in\n  "list packages") printf 'package:com.updated\\npackage:com.pathless\\n' ;;\n  *) echo "$*" >> "${dir}/mutations" ;;\nesac`)
    run()
    assert.ok(!fs.existsSync(`${dir}/mutations`))
    for (const suffix of ['old', 'boot', 'last']) {
      assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.${suffix}`, 'utf8'), 'com.hidden /system/app/Hidden/Hidden.apk Hidden\n')
      assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt.${suffix}`, 'utf8'), '/system/media/test')
    }
  })

  test('service retries journal-only restores until install-existing succeeds', t => {
    const { dir, persist, run } = serviceFixture(t)
    fs.writeFileSync(`${persist}/nuke_list.txt`, '')
    fs.writeFileSync(`${persist}/pm_uninstalled.txt`, 'com.lost\n')
    writeStub(`${dir}/bin`, 'pm', `case "$1" in\n  install-existing) echo "$2" >> '${dir}/attempts'; [ -f '${dir}/succeed' ] ;;\n  *) exit 0 ;;\nesac`)
    run()
    assert.equal(fs.readFileSync(`${persist}/pm_uninstalled.txt`, 'utf8'), 'com.lost\n')
    fs.writeFileSync(`${dir}/succeed`, '')
    run()
    assert.equal(fs.readFileSync(`${dir}/attempts`, 'utf8'), 'com.lost\ncom.lost\n')
    assert.ok(!fs.existsSync(`${persist}/pm_uninstalled.txt`))
  })

  for (const fails of [false, true]) {
    test(`module uninstall ${fails ? 'keeps failed' : 'restores'} journal-only packages`, t => {
      const dir = tempDir(t, 'san-uninstall-')
      const persist = `${dir}/persist`
      fs.mkdirSync(persist); fs.mkdirSync(`${dir}/bin`)
      fs.writeFileSync(`${persist}/pm_uninstalled.txt`, 'com.lost\n')
      writeStub(`${dir}/bin`, 'pm', `printf '%s ' "$@" >> '${dir}/calls'\necho >> '${dir}/calls'\ncase "$1" in path) exit 1 ;; install-existing) exit ${fails ? 1 : 0} ;; esac\nexit 0`)
      fs.writeFileSync(`${dir}/uninstall.sh`, fs.readFileSync(path.join(root, '../module/uninstall.sh'), 'utf8')
        .replace('PERSIST_DIR="/data/adb/system_app_nuker"', `PERSIST_DIR="${persist}"`)
        .replace('MODULE_UPDATE_DIR="/data/adb/modules_update/system_app_nuker"', `MODULE_UPDATE_DIR="${dir}/staged"`))
      runSh(`PATH="${binPath(`${dir}/bin`)}:$PATH" sh '${dir}/uninstall.sh'`)
      assert.match(fs.readFileSync(`${dir}/calls`, 'utf8'), /install-existing com.lost/)
      assert.equal(fs.existsSync(persist), fails)
      if (fails) assert.equal(fs.readFileSync(`${persist}/pm_uninstalled.txt`, 'utf8'), 'com.lost\n')
    })
  }
})
