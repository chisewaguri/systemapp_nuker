const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { root, load, tempDir, binPath, writeStub, runSh, extractShellFns } = require('../helpers/runtime.cjs')

const nukeScript = path.join(root, '../module/nuke.sh').replaceAll('\\', '/')

function nukeSandbox(t, { config, nukeList, rawWhiteouts = '', pmStub, busyboxStub = '[ "$1" = mknod ] && : > "$2"\nexit 0' }) {
  const dir = tempDir(t, 'san-nuke-')
  const persist = `${dir}/data/adb/system_app_nuker`
  const mod = `${dir}/data/adb/modules/system_app_nuker`
  const update = `${dir}/data/adb/modules_update/system_app_nuker`
  for (const d of [`${dir}/bin`, persist, mod]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(`${mod}/nuke.sh`, '')
  fs.writeFileSync(`${persist}/config.sh`, config)
  fs.writeFileSync(`${persist}/nuke_list.txt`, nukeList)
  if (rawWhiteouts) fs.writeFileSync(`${persist}/raw_whiteouts.txt`, rawWhiteouts)
  writeStub(`${dir}/bin`, 'pm', typeof pmStub === 'function' ? pmStub(dir) : pmStub)
  writeStub(`${dir}/bin`, 'busybox', busyboxStub)
  const run = (env = '', args = '') => runSh(`PATH="${binPath(`${dir}/bin`)}:$PATH" SAN_TEST_ROOT="${dir}" ${env} sh "${nukeScript}" ${args}`)
  return { dir, persist, mod, update, run }
}

describe('module nuke path & list safety', () => {
  test('whiteouts reject /data and traversal paths and skip partition roots', () => {
    const source = fs.readFileSync(nukeScript, 'utf8')
    const targets = source.match(/targets="[\s\S]*?"/)[0]
    const fn = extractShellFns('module/nuke.sh', 'whiteout_create')
    // Android mksh echo expands backslashes; emulate it to keep paths honest.
    const stubs = "\nMODULE_UPDATE_DIR=/fixture\necho() { printf '%b\\n' \"$*\"; }\nmkdir() { printf '%s\\n' \"$target\"; }\nchmod() { :; }\nrm() { :; }\nbusybox() { :; }\n"
    for (const [input, status, target] of [
      ['/data', 1], ['/data/app/Foo', 1], ['/system/data/app/Foo', 1], ['/system/../data/foo', 1],
      ['/', 0], ['/system', 0], ['//system//', 0], ['/vendor', 0], ['/system/product/', 0],
      ['/mi_ext', 0], ['/system/my_product', 0], ['/odm', 0],
      ['/my_product/app/Foo', 0, '/system/my_product/app/Foo'],
      ['/system/etc/a\\tb.xml', 0, '/system/etc/a\\tb.xml'],
    ]) {
      const result = runSh(`IFS='\n'\n${targets}\n${fn}${stubs}whiteout_create '${input}'`)
      assert.equal(result.status, status, input)
      assert.equal(result.stdout, target ? `/fixture${target}\n` : '', input)
    }
  })

  test('shell and WebUI parse nuke_list lines consistently', () => {
    const fns = extractShellFns('module/nuke.sh', 'is_apk_path', 'parse_list_line')
    const { parseNukeLine } = load('src/lib/nukeList.ts', {})
    for (const [line, pkg, apk, label, checkWebui = true] of [
      ['com.a /system/app/A/A.apk My App', 'com.a', '/system/app/A/A.apk', 'My App'],
      ['com.c Old Label', 'com.c', '', 'Old Label'],
      ['com.e /system/bad Label E', 'com.e', '', 'Label E'],
      ['com.f', 'com.f', '', '', false],
      ['\tcom.b\t/system/app/B/B.apk\tLabel B', 'com.b', '/system/app/B/B.apk', 'Label B', false],
      ['com.d /data/app/x/base.apk D', 'com.d', '', 'D', false],
    ]) {
      const result = runSh(`${fns}\nparse_list_line '${line}'; echo "$package_name|$saved_path|$label"`)
      assert.equal(result.stdout.trim(), `${pkg}|${apk}|${label}`, line)
      if (checkWebui) {
        assert.deepEqual(parseNukeLine(line), { packageName: pkg, apkPath: apk, appLabel: label }, line)
      }
    }
  })

  test('cached_apk_paths matches exact packages in UTF-16LE cache and skips /data copies', t => {
    const dir = tempDir(t, 'san-cache-')
    const entry = (name, pkg, apk) => fs.writeFileSync(`${dir}/${name}`,
      Buffer.from(`\u0007Baklava\u001a${pkg}${String.fromCharCode(apk.length)}${apk}\uFFFD`, 'utf16le'))
    entry('YouTube-16-1', 'com.google.android.youtube', '/product/app/YouTube/YouTube.apk')
    entry('Foo2-16-1', 'com.foo2', '/system/app/Foo2/Foo2.apk')
    entry('Wall-16-1', 'com.wall', '/product/overlay/MiuiGlobalWallpaperOverlay.apk')
    entry('Bar-16-1', 'com.bar', '/system/app/Bar/Bar.apk')
    entry('Bar-16-2', 'com.bar', '/data/app/~~x/com.bar-1/base.apk')
    const fn = extractShellFns('module/nuke.sh', 'cached_apk_paths').replace('/data/system/package_cache/*/*', `${dir}/*`)
    const result = runSh(`${fn}\ncached_apk_paths 'com.google.android.youtube com.foo com.wall com.bar'`)
    assert.deepEqual(result.stdout.trim().split('\n').sort(), [
      'com.bar /system/app/Bar/Bar.apk',
      'com.google.android.youtube /product/app/YouTube/YouTube.apk',
      'com.wall /product/overlay/MiuiGlobalWallpaperOverlay.apk',
    ])
  })

  test('preserve_whiteouts keeps active app and raw whiteouts and drops restored or unowned ones', t => {
    const dir = tempDir(t, 'san-preserve-')
    const persist = `${dir}/persist`, mod = `${dir}/mod`
    fs.mkdirSync(persist); fs.mkdirSync(mod)
    fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.kept /system/app/Kept/Kept.apk Kept\n')
    fs.writeFileSync(`${persist}/nuke_list.txt.old`, 'com.kept /system/app/Kept/Kept.apk Kept\ncom.restored /system/app/Restored/Restored.apk Restored\n')
    fs.writeFileSync(`${persist}/raw_whiteouts.txt`, '/system/etc/kept file.xml\n')
    fs.writeFileSync(`${persist}/raw_whiteouts.txt.old`, '/system/etc/kept file.xml\n/system/etc/restored.xml\n')
    const fn = extractShellFns('module/nuke.sh', 'preserve_whiteouts')
    const result = runSh(`
MODDIR='${mod}'; PERSIST_DIR='${persist}'; REMOVE_LIST='${persist}/nuke_list.txt'
find() { printf '%s\\n' '${mod}/system/app/Kept' '${mod}/system/app/Restored' '${mod}/system/etc/kept file.xml' '${mod}/system/etc/restored.xml' '${mod}/system/app/Unowned'; }
whiteout_create() { echo "$1" >> '${dir}/created'; }
${fn}
preserve_whiteouts
`)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(fs.readFileSync(`${dir}/created`, 'utf8').trim().split('\n').sort(), [
      '/system/app/Kept',
      '/system/etc/kept file.xml',
    ])
  })
})

describe('module nuke execution & rollback', () => {
  for (const mode of ['whiteout_only', 'whiteout_uninstall', 'uninstall_only']) {
    test(`applies ${mode} without crossing mode boundaries`, t => {
      const { dir, persist, update, run } = nukeSandbox(t, {
        config: `nuke_mode=${mode}\n`,
        nukeList: 'com.a  App A\ncom.ov  Overlay\n',
        rawWhiteouts: '/system/vendor\n/system/etc/hidden.xml\n',
        pmStub: dir => `
case "$1 $2" in
  "list packages") case "$*" in *factory-only*) ;; *-s*) printf 'package:com.a\\npackage:com.ov\\n' ;; *) [ ! -f "${dir}/uninstalled" ] || ! grep -qx "$3" "${dir}/uninstalled" && echo "package:$3" ;; esac ;;
  "path com.a") echo package:/system/app/A/A.apk ;;
  "path com.ov") echo package:/product/overlay/Ov.apk ;;
  "uninstall -k") echo "$5" >> "${dir}/uninstalled" ;;
  "uninstall --user") echo "$4" >> "${dir}/uninstalled" ;;
esac`,
      })
      const result = run('DUMMYZIP=true')
      assert.equal(result.status, 0, result.stderr)
      assert.ok(fs.statSync(`${update}/system/etc/hidden.xml`).isFile())
      assert.ok(!fs.existsSync(`${update}/system/vendor`) && !fs.existsSync(`${update}/vendor`))
      if (mode !== 'uninstall_only') {
        assert.ok(fs.statSync(`${update}/system/app/A`).isFile())
        assert.ok(fs.statSync(`${update}/system/product/overlay/Ov.apk`).isFile())
        assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), 'com.a /system/app/A/A.apk App A\ncom.ov /product/overlay/Ov.apk Overlay\n')
      } else {
        assert.ok(!fs.existsSync(`${update}/system/app/A`))
      }
      if (mode === 'whiteout_only') assert.ok(!fs.existsSync(`${dir}/uninstalled`))
      else assert.equal(fs.readFileSync(`${dir}/uninstalled`, 'utf8'), 'com.a\ncom.ov\n')
    })
  }

  test('whiteout_only resolves updated factory APKs without mutating packages during update', t => {
    const { dir, persist, update, run } = nukeSandbox(t, {
      config: 'nuke_mode=whiteout_only\n',
      nukeList: 'com.updated  Updated\ncom.legacy  Legacy\n',
      pmStub: dir => `
case "$1 $2" in
  "list packages") case "$*" in *factory-only*) echo 'package:/system/app/Updated/Updated.apk=com.updated' ;; *) echo package:com.updated ;; esac ;;
  "path com.updated") echo package:/data/app/updated/base.apk ;;
  uninstall*|enable*|install-existing*) echo "$*" >> "${dir}/mutations"; exit 1 ;;
esac`,
    })
    const result = run('', 'update')
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!fs.existsSync(`${dir}/mutations`))
    assert.ok(fs.existsSync(`${update}/system/app/Updated`))
    assert.match(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), /com.updated \/system\/app\/Updated\/Updated.apk Updated/)
  })

  test('failed repeated webui nukes restore staged state without clobbering boot baseline', t => {
    const baseline = 'com.boot /system/app/Boot/Boot.apk Boot\n'
    const { dir, persist, update, run } = nukeSandbox(t, {
      config: 'nuke_mode=whiteout_only\ncurrent_manager=KSU\n',
      nukeList: '',
      pmStub: 'exit 0',
    })
    fs.writeFileSync(`${persist}/nuke_list.txt.old`, baseline)
    fs.writeFileSync(`${persist}/raw_whiteouts.txt.old`, '')
    writeStub(`${dir}/bin`, 'ksud', `
rm -rf "${update}"
if [ -f "${dir}/fail-install" ]; then exit 1; fi
mkdir -p "${update}/system/app"
echo staged > "${update}/system/app/whiteout"
`)
    for (const selected of ['com.first /system/app/First/First.apk First\n', 'com.second /system/app/Second/Second.apk Second\n']) {
      fs.rmSync(`${dir}/fail-install`, { force: true })
      fs.writeFileSync(`${persist}/nuke_list.txt`, selected)
      fs.writeFileSync(`${persist}/raw_whiteouts.txt`, `/system/${selected.slice(4, 9)}`)
      assert.equal(run().status, 0)
      fs.writeFileSync(`${persist}/nuke_list.txt.old`, 'com.ui /system/app/Ui/Ui.apk Ui\n')
      fs.writeFileSync(`${dir}/fail-install`, '')
      for (let attempt = 0; attempt < 2; attempt++) {
        fs.writeFileSync(`${persist}/nuke_list.txt`, 'com.pending /system/app/P/P.apk Pending\n')
        fs.writeFileSync(`${persist}/raw_whiteouts.txt`, '/system/pending')
        assert.equal(run().status, 1)
        assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), selected)
        assert.equal(fs.readFileSync(`${persist}/raw_whiteouts.txt`, 'utf8'), `/system/${selected.slice(4, 9)}`)
        assert.equal(fs.readFileSync(`${update}/system/app/whiteout`, 'utf8'), 'staged\n')
        assert.equal(fs.readFileSync(`${persist}/nuke_list.txt.boot`, 'utf8'), baseline)
      }
    }
  })

  test('failed uninstall_only nuke reverts lists and journals unrestored packages', t => {
    const old = 'com.old /system/app/Old/Old.apk Old\n'
    const { dir, persist, run } = nukeSandbox(t, {
      config: 'nuke_mode=uninstall_only\ncurrent_manager=KSU\n',
      nukeList: old + 'com.new /system/app/New/New.apk New\n',
      rawWhiteouts: '/system/etc/test.xml\n',
      busyboxStub: 'exit 1',
      pmStub: dir => `
case "$1 $2" in
  'list packages') case "$3" in -s|--factory-only) ;; *) grep -qx "$3" '${dir}/uninstalled' || echo "package:$3" ;; esac ;;
  'uninstall --user') echo "$4" >> '${dir}/uninstalled' ;;
  install-existing*) echo "$2" >> '${dir}/restored'; exit 1 ;;
esac
exit 0`,
    })
    for (const suffix of ['old', 'last']) fs.writeFileSync(`${persist}/nuke_list.txt.${suffix}`, old)
    fs.writeFileSync(`${persist}/raw_whiteouts.txt.last`, '')
    fs.writeFileSync(`${dir}/uninstalled`, 'com.old\n')
    writeStub(`${dir}/bin`, 'ksud', `DUMMYZIP=true sh '${nukeScript}'`)
    const result = run()
    assert.equal(result.status, 1, result.stderr)
    assert.equal(fs.readFileSync(`${persist}/nuke_list.txt`, 'utf8'), old)
    assert.equal(fs.readFileSync(`${dir}/restored`, 'utf8'), 'com.new\n')
    assert.ok(fs.readFileSync(`${dir}/uninstalled`, 'utf8').includes('com.old'))
    assert.match(fs.readFileSync(`${persist}/pm_uninstalled.txt`, 'utf8'), /com.new/)
  })
})
