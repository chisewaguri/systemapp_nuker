import { exec } from 'kernelsu-alt'
import { File } from './File'
import { shellQuote } from '../shell'

async function testPath(flag: '-e' | '-f' | '-d', path: string, op: string): Promise<boolean> {
  const { errno, stdout, stderr } = await exec(`if [ ${flag} ${shellQuote(path)} ]; then printf 1; else printf 0; fi`)
  if (errno === 0) {
    const marker = stdout.trim()
    if (marker === '1') return true
    if (marker === '0') return false
  }
  throw new Error(`File.${op} failed (${errno}): ${stderr}`)
}

export class ShellFile extends File {
  async exist(path: string): Promise<boolean> {
    return testPath('-e', path, 'exist')
  }

  async isFile(path: string): Promise<boolean> {
    return testPath('-f', path, 'isFile')
  }

  async isDirectory(path: string): Promise<boolean> {
    return testPath('-d', path, 'isDirectory')
  }

  async read(path: string): Promise<string> {
    const result = await exec(`cat ${shellQuote(path)}`)
    if (result.errno !== 0) throw new Error(`File.read failed (${result.errno}): ${result.stderr}`)
    return result.stdout
  }

  // the host passes stdout back as one javascript call, which never returns for a file this big
  async readLarge(path: string): Promise<string> {
    const quoted = shellQuote(path)
    const step = 2000
    let content = ''
    for (let start = 1; ; start += step) {
      const { errno, stdout, stderr } = await exec(`sed -n '${start},${start + step - 1}p' ${quoted}`)
      if (errno !== 0) throw new Error(stderr.trim() || `could not read ${path}`)
      if (!stdout) return content
      content += stdout.endsWith('\n') ? stdout : `${stdout}\n`
    }
  }

  async readIfExists(path: string): Promise<string> {
    const quoted = shellQuote(path)
    const result = await exec(`[ ! -e ${quoted} ] || cat ${quoted}`)
    if (result.errno !== 0) throw new Error(`File.readIfExists failed (${result.errno}): ${result.stderr}`)
    return result.stdout
  }

  async write(path: string, data: string): Promise<void> {
    const result = await exec(`
      target=${shellQuote(path)}
      content=${shellQuote(data.trim())}
      tmp="$target.tmp"
      if [ -e "$target" ]; then
        cp -p "$target" "$tmp" 2>/dev/null
      else
        true > "$tmp" 2>/dev/null
      fi
      # Some hosts refuse to create files next to the target, so write it in place there
      # and put the original back if that write fails.
      if [ $? -ne 0 ]; then
        rm -f "$tmp" 2>/dev/null
        if [ -e "$target" ]; then
          old=$(cat "$target" && echo x) || exit 1
        fi
        printf '%s\\n' "$content" > "$target" && exit
        [ -e "$target" ] && printf '%s' "\${old%x}" > "$target"
        exit 1
      fi
      trap 'rm -f "$tmp"' EXIT HUP INT TERM
      printf '%s\\n' "$content" > "$tmp" || exit 1
      mv -f "$tmp" "$target"
    `)
    if (result.errno !== 0) throw new Error(`File.write failed (${result.errno}): ${result.stderr}`)
  }

  async copy(src: string, dst: string): Promise<void> {
    const result = await exec(`
      src=${shellQuote(src)}
      dst=${shellQuote(dst)}
      tmp="$dst.tmp.$$"
      cp -f "$src" "$tmp" && mv -f "$tmp" "$dst" || { rm -f "$tmp"; exit 1; }
    `)
    if (result.errno !== 0) throw new Error(`File.copy failed (${result.errno}): ${result.stderr}`)
  }

  async move(src: string, dst: string): Promise<void> {
    const result = await exec(`mv -f ${shellQuote(src)} ${shellQuote(dst)}`)
    if (result.errno !== 0) throw new Error(`File.move failed (${result.errno}): ${result.stderr}`)
  }

  async delete(path: string): Promise<void> {
    const result = await exec(`rm -f ${shellQuote(path)}`)
    if (result.errno !== 0) throw new Error(`File.delete failed (${result.errno}): ${result.stderr}`)
  }

  async createDirectory(dir: string): Promise<void> {
    const result = await exec(`mkdir -p ${shellQuote(dir)}`)
    if (result.errno !== 0) throw new Error(`File.createDirectory failed (${result.errno}): ${result.stderr}`)
  }
}
