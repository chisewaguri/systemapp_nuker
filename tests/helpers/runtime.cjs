const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createRequire } = require('node:module')

const root = path.resolve(__dirname, '../../webui')
const ts = createRequire(path.join(root, 'package.json'))('typescript')
const shell = process.env.TEST_SHELL || (process.platform === 'win32' ? 'C:/Program Files/Git/bin/sh.exe' : '/bin/sh')

function load(relative, imports, globals = {}) {
  const filename = path.join(root, relative)
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  })
  const module = { exports: {} }
  new Function('require', 'module', 'exports', ...Object.keys(globals), outputText)(name => {
    assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`)
    return imports[name]
  }, module, module.exports, ...Object.values(globals))
  return module.exports
}

const fileBase = load('src/lib/file/File.ts', {})
const shellModule = load('src/lib/shell.ts', {})

function tempDir(t, prefix = 'san-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)).replaceAll('\\', '/')
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function binPath(dir) {
  return process.platform === 'win32' ? `$(cygpath -u '${dir}')` : dir
}

function writeStub(binDir, name, body) {
  const p = path.join(binDir, name)
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  fs.chmodSync(p, 0o755)
}

function runSh(script, opts = {}) {
  const result = spawnSync(shell, ['-c', script], { encoding: 'utf8', ...opts })
  if (result.error) throw result.error
  return result
}

function extractShellFns(relPath, ...names) {
  const source = fs.readFileSync(path.join(root, '..', relPath), 'utf8')
  return names.map(name => {
    const match = source.match(new RegExp(`${name}\\(\\) \\{[\\s\\S]*?\\n\\}`))
    assert.ok(match, `Missing shell function ${name} in ${relPath}`)
    return match[0]
  }).join('\n')
}

function createShellFile(exec) {
  const { ShellFile } = load('src/lib/file/ShellFile.ts', {
    'kernelsu-alt': { exec },
    './File': fileBase,
    '../shell': shellModule,
  })
  return new ShellFile()
}

function createKsuIo({ rename = fs.renameSync } = {}) {
  const io = {
    File: p => ({
      exists: () => fs.existsSync(p),
      isFile: () => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false,
      isDirectory: () => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false,
      isSymlink: () => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
      delete: () => { fs.unlinkSync(p); return true },
      deleteRecursive: () => { throw new Error('unexpected recursive delete') },
      mkdirs: () => { fs.mkdirSync(p, { recursive: true }); return true },
      renameTo: dst => rename(p, dst) !== false,
    }),
    FileInputStream: () => ({
      open: p => fs.openSync(p, 'r'),
      read: (fd, size) => {
        const buf = Buffer.alloc(size)
        return buf.toString('base64', 0, fs.readSync(fd, buf))
      },
      close: fd => { fs.closeSync(fd); return true },
    }),
    FileOutputStream: () => ({
      open: p => fs.openSync(p, 'w'),
      write: (fd, data) => { fs.writeFileSync(fd, Buffer.from(data, 'base64')); return true },
      flush: () => true,
      close: fd => { fs.closeSync(fd); return true },
    }),
  }
  const { KsuIo } = load('src/lib/file/KsuIo.ts', { 'kernelsu-alt': { io }, './File': fileBase })
  return new KsuIo()
}

module.exports = {
  root, shell, load, shellModule,
  tempDir, binPath, writeStub, runSh, extractShellFns,
  createShellFile, createKsuIo,
}
