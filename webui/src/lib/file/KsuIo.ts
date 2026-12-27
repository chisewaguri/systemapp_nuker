import { io } from 'kernelsu-alt'
import { File } from './File'

const CHUNK_SIZE = 32768
const CHAR_CHUNK_SIZE = 8192

let tempCounter = 0

function tempPath(path: string): string {
  tempCounter = (tempCounter + 1) % 1_000_000
  return `${path}.tmp.${tempCounter}`
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let offset = 0; offset < bytes.length; offset += CHAR_CHUNK_SIZE) {
    parts.push(String.fromCharCode(...bytes.subarray(offset, offset + CHAR_CHUNK_SIZE)))
  }
  return btoa(parts.join(''))
}

function closeStream(
  close: () => boolean,
  hasError: boolean,
  errorMessage: string,
): Error | null {
  try {
    if (!close() && !hasError) return new Error(errorMessage)
  } catch (closeError) {
    if (!hasError) return closeError instanceof Error ? closeError : new Error(String(closeError))
  }
  return null
}

function cleanupQuietly(path: string): void {
  try {
    io.File(path).delete()
  } catch { /* best-effort temp cleanup */ }
}

function renameOrCleanup(temporary: string, target: string, errorMessage: string): void {
  let renamed: boolean
  try {
    renamed = io.File(temporary).renameTo(target)
  } catch (error) {
    cleanupQuietly(temporary)
    throw error
  }
  if (!renamed) {
    cleanupQuietly(temporary)
    throw new Error(errorMessage)
  }
}

export class KsuIo extends File {
  async exist(path: string): Promise<boolean> {
    const target = io.File(path)
    return target.exists() || target.isSymlink()
  }

  async isFile(path: string): Promise<boolean> {
    return io.File(path).isFile()
  }

  async isDirectory(path: string): Promise<boolean> {
    return io.File(path).isDirectory()
  }

  async read(path: string): Promise<string> {
    const source = io.File(path)
    if (!source.isFile()) throw new Error(`File.read failed: ${path}`)
    const stream = io.FileInputStream()
    const id = stream.open(path)
    if (!id) throw new Error(`File.read failed: ${path}`)
    const decoder = new TextDecoder()
    let content = ''
    let failed = false
    let closeError: Error | null
    try {
      while (true) {
        const chunk = stream.read(id, CHUNK_SIZE)
        if (!chunk) break
        content += decoder.decode(decodeBase64(chunk), { stream: true })
      }
      content += decoder.decode()
    } catch (error) {
      failed = true
      throw error
    } finally {
      closeError = closeStream(() => stream.close(id), failed, `File.read failed to close: ${path}`)
    }
    if (closeError) throw closeError
    return content
  }

  async readLarge(path: string): Promise<string> {
    return this.read(path)
  }

  async readIfExists(path: string): Promise<string> {
    const source = io.File(path)
    if (!source.exists() && !source.isSymlink()) return ''
    return this.read(path)
  }

  async write(path: string, data: string): Promise<void> {
    const temporary = tempPath(path)
    const stream = io.FileOutputStream()
    const id = stream.open(temporary, false)
    if (!id) throw new Error(`File.write failed: ${temporary}`)
    const bytes = new TextEncoder().encode(`${data.trim()}\n`)
    let failed = false
    let closeError: Error | null
    try {
      for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
        const chunk = bytes.subarray(offset, offset + CHUNK_SIZE)
        if (!stream.write(id, encodeBase64(chunk))) {
          throw new Error(`File.write failed: ${temporary}`)
        }
      }
      if (!stream.flush(id)) throw new Error(`File.write failed: ${temporary}`)
    } catch (error) {
      failed = true
      throw error
    } finally {
      closeError = closeStream(() => stream.close(id), failed, `File.write failed to close: ${temporary}`)
      if (failed || closeError) cleanupQuietly(temporary)
    }
    if (closeError) throw closeError
    renameOrCleanup(temporary, path, `File.write failed to move: ${temporary} -> ${path}`)
  }

  async copy(src: string, dst: string): Promise<void> {
    const source = io.File(src)
    if (!source.isFile()) throw new Error(`File.copy failed: ${src}`)
    if (src === dst) return
    const inStream = io.FileInputStream()
    const inId = inStream.open(src)
    if (!inId) throw new Error(`File.copy failed: ${src}`)

    const temporary = tempPath(dst)
    const outStream = io.FileOutputStream()
    let outId = ''
    let failed = false
    let closeError: Error | null
    try {
      outId = outStream.open(temporary, false)
      if (!outId) throw new Error(`File.copy failed: ${temporary}`)
      while (true) {
        const chunk = inStream.read(inId, CHUNK_SIZE)
        if (!chunk) break
        if (!outStream.write(outId, chunk)) {
          throw new Error(`File.copy failed: ${temporary}`)
        }
      }
      if (!outStream.flush(outId)) throw new Error(`File.copy failed: ${temporary}`)
    } catch (error) {
      failed = true
      throw error
    } finally {
      const outCloseError = outId
        ? closeStream(() => outStream.close(outId), failed, `File.copy failed to close: ${temporary}`)
        : null
      const inCloseError = closeStream(() => inStream.close(inId), failed || outCloseError !== null, `File.copy failed to close: ${src}`)
      closeError = outCloseError ?? inCloseError
      if ((failed || closeError) && outId) cleanupQuietly(temporary)
    }
    if (closeError) throw closeError
    renameOrCleanup(temporary, dst, `File.copy failed to move: ${temporary} -> ${dst}`)
  }

  async move(src: string, dst: string): Promise<void> {
    const source = io.File(src)
    if (!source.exists() && !source.isSymlink()) {
      throw new Error(`File.move failed: ${src} does not exist`)
    }
    if (src === dst) return
    if (!source.renameTo(dst)) {
      throw new Error(`File.move failed: ${src} -> ${dst}`)
    }
  }

  async delete(path: string): Promise<void> {
    const target = io.File(path)
    if (!target.exists() && !target.isSymlink()) return
    if (target.isDirectory() && !target.isSymlink()) {
      throw new Error(`File.delete failed: ${path} is a directory`)
    }
    if (!target.delete()) {
      throw new Error(`File.delete failed: ${path}`)
    }
  }

  async createDirectory(dir: string): Promise<void> {
    const target = io.File(dir)
    if (!target.isDirectory() && !target.mkdirs()) {
      throw new Error(`File.createDirectory failed: ${dir}`)
    }
  }
}
