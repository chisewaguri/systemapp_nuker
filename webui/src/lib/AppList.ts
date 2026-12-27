import { exec, pm, type PackageInfoPerUid, type PackagesInfo } from 'kernelsu-alt'
import { PERSIST_DIR } from '../constant'
import { file } from './file'
import { isDev } from './utils'
import { parseNukeLine } from './nukeList'
import { loadUad } from './uad'

export interface AppInfo extends Omit<PackagesInfo, 'versionName' | 'versionCode' | 'uid'> {
  versionName: string | null
  versionCode: number | null
  uid: number | null
  nuked: boolean
  pending: boolean
}

interface NukeInfo {
  packageName: string
  appLabel: string
}

function parseNuking(content: string): NukeInfo[] {
  return content
    .split('\n')
    .filter(line => line.trim() && !line.startsWith('#') && !line.startsWith('$'))
    .map(line => {
      const { packageName, appLabel } = parseNukeLine(line)
      return { packageName, appLabel }
    })
}

function isPackageInfo(entry: unknown): entry is PackageInfoPerUid {
  if (typeof entry !== 'object' || entry === null || 'error' in entry) return false
  const candidate = entry as { packageName?: unknown }
  return typeof candidate.packageName === 'string' && candidate.packageName.length > 0
}

interface KsuPackageBridge {
  pm?: () => { listPackages: (type: string) => string }
  listPackages?: (type: string) => string
}

function validPackageList(pkgs: unknown): string[] | null {
  if (!Array.isArray(pkgs)) return null
  if (!pkgs.every(pkg => typeof pkg === 'string' && pkg.length > 0 && !pkg.includes('\n'))) return null
  return [...new Set(pkgs)]
}

// kernelsu-alt's pm.listPackages falls back to spawn(), which emits host errors before its
// listener is attached (hanging forever) and splits stdout chunks instead of lines.
async function listSystemPackages(): Promise<string[]> {
  const ksu = (globalThis as { ksu?: KsuPackageBridge }).ksu
  if (typeof ksu?.pm === 'function') {
    try {
      const valid = validPackageList(JSON.parse(ksu.pm().listPackages('system')))
      if (valid) return valid
    } catch { /* fall through to legacy or shell pm */ }
  }
  if (typeof ksu?.listPackages === 'function') {
    try {
      const valid = validPackageList(JSON.parse(ksu.listPackages('system')))
      if (valid) return valid
    } catch { /* fall through to shell pm */ }
  }
  if (!ksu && pm.support) {
    try {
      const valid = validPackageList(await pm.listPackages('system'))
      if (valid) return valid
    } catch { /* fall back to shell pm */ }
  }
  const { errno, stdout, stderr } = await exec('pm list packages -s')
  if (errno !== 0) throw new Error(`pm list packages failed (${errno}): ${stderr}`)
  return [...new Set(stdout.split('\n').map(line => line.trim().replace(/^package:/, '')).filter(Boolean))]
}

const labelCollator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true })

// pending apps first, then by the name shown in the list
function byPendingThenLabel(a: AppInfo, b: AppInfo): number {
  if (a.pending !== b.pending) return a.pending ? -1 : 1
  return labelCollator.compare(a.appLabel, b.appLabel)
}

export default class AppList {
  #apps: AppInfo[] = []
  #nuking: NukeInfo[] = []
  #savedNuking: NukeInfo[] = []
  #writable = false
  #refreshSeq = 0
  #ready: Promise<void>

  readonly #nukeListPath = `${PERSIST_DIR}/nuke_list.txt`

  constructor() {
    this.#ready = this.#init()
  }

  async #init() {
    // labels come from the uad list, so load it with the apps to avoid relabeling after first render
    await Promise.all([this.#refresh(), loadUad()])
  }

  async #refresh() {
    const seq = ++this.#refreshSeq
    const previousApps = this.#apps
    const previousNuking = this.#nuking.map(app => ({ ...app }))
    this.#writable = false
    try {
      let apps: AppInfo[]
      let oldNukeList = ''
      let currentNukeList = ''
      if (isDev()) {
        apps = await this.#getSystemAppList()
      } else {
        ;[apps, oldNukeList, currentNukeList] = await Promise.all([
          this.#getSystemAppList(),
          file.readIfExists(`${this.#nukeListPath}.old`),
          file.readIfExists(this.#nukeListPath),
        ])
      }
      if (seq !== this.#refreshSeq) return
      this.#apps = apps
      this.#applyNukedAppList(oldNukeList)
      this.#applyNukePendingList(currentNukeList)
      this.#writable = true
    } catch (error) {
      if (seq !== this.#refreshSeq) return
      this.#apps = previousApps
      this.#nuking = previousNuking
      this.#updatePending()
      throw error
    }
  }

  async #getSystemAppList() {
    if (isDev()) {
      return [
        { packageName: 'com.android.settings', versionName: '14.0', versionCode: 1, appLabel: 'Settings', isSystem: true, uid: 1000, nuked: false, pending: false },
        { packageName: 'com.android.systemui', versionName: '14.0', versionCode: 1, appLabel: 'System UI', isSystem: true, uid: 1000, nuked: false, pending: false },
        { packageName: 'com.miui.home', versionName: '14.0', versionCode: 1, appLabel: 'Mi Launcher', isSystem: true, uid: 1000, nuked: false, pending: false },
        { packageName: 'com.android.chrome', versionName: '120.0', versionCode: 1, appLabel: 'Chrome', isSystem: false, uid: 10100, nuked: false, pending: false },
        { packageName: 'com.google.android.gms', versionName: '24.0', versionCode: 1, appLabel: 'Google Play Services', isSystem: true, uid: 1000, nuked: false, pending: false },
        { packageName: 'com.facebook.katana', versionName: '400.0', versionCode: 1, appLabel: 'Facebook', isSystem: false, uid: 10101, nuked: false, pending: false },
        { packageName: 'com.spotify.music', versionName: '9.0', versionCode: 1, appLabel: 'Spotify', isSystem: false, uid: 10102, nuked: false, pending: false },
        { packageName: 'com.miui.videoplayer', versionName: '5.0', versionCode: 1, appLabel: 'Mi Video', isSystem: true, uid: 1000, nuked: false, pending: false },
        { packageName: 'com.xiaomi.midrive', versionName: '3.0', versionCode: 1, appLabel: 'Mi Drive', isSystem: true, uid: 1000, nuked: false, pending: false },
      ]
    }

    const pkgs = await listSystemPackages()

    let infos: unknown[] = []
    if (pkgs.length > 0) {
      try {
        const raw = await pm.getPackagesInfo(pkgs)
        if (Array.isArray(raw)) infos = raw
      } catch {
        infos = []
      }
    }

    const infoByPackage = new Map<string, PackageInfoPerUid>()
    for (const result of infos) {
      if (!isPackageInfo(result)) continue
      const previous = infoByPackage.get(result.packageName)
      if (!previous || (previous.userId !== 0 && result.userId === 0)) {
        infoByPackage.set(result.packageName, result)
      }
    }

    return pkgs.map((packageName: string) => {
      const info = infoByPackage.get(packageName)
      return {
        packageName,
        appLabel: info?.appLabel || packageName,
        versionName: info?.versionName ?? null,
        versionCode: info?.versionCode ?? null,
        uid: info?.uid ?? null,
        isSystem: info?.isSystem ?? true,
        nuked: false,
        pending: false,
      }
    })
  }

  #applyNukedAppList(nukeList: string) {
    const byPkg = new Map(this.#apps.map(app => [app.packageName, app]))
    if (isDev()) {
      for (const pkg of ['com.android.chrome', 'com.facebook.katana']) {
        const existing = byPkg.get(pkg)
        if (existing) {
          existing.nuked = true
        } else {
          const added: AppInfo = {
            packageName: pkg, versionName: null, versionCode: null,
            appLabel: pkg === 'com.android.chrome' ? 'Chrome' : 'Facebook',
            isSystem: false, uid: null, nuked: true, pending: false,
          }
          this.#apps.push(added)
          byPkg.set(pkg, added)
        }
      }
      return
    }

    const nukedApps = nukeList.split('\n').filter(line => line.trim() && !line.startsWith('#') && !line.startsWith('$'))

    for (const line of nukedApps) {
      const { packageName: pkg, appLabel: label } = parseNukeLine(line)

      const existing = byPkg.get(pkg)
      if (existing) {
        existing.nuked = true
      } else {
        const added: AppInfo = {
          packageName: pkg,
          versionName: null,
          versionCode: null,
          appLabel: label,
          isSystem: true,
          uid: null,
          nuked: true,
          pending: false,
        }
        this.#apps.push(added)
        byPkg.set(pkg, added)
      }
    }
  }

  #applyNukePendingList(nukeList: string) {
    if (isDev()) {
      const nukingPkgs = new Set(['com.miui.videoplayer', 'com.xiaomi.midrive'])
      this.#nuking = this.#apps
        .filter(app => nukingPkgs.has(app.packageName))
        .map(app => ({ packageName: app.packageName, appLabel: app.appLabel }))
      this.#savedNuking = this.#nuking.map(app => ({ ...app }))
      this.#updatePending()
      return
    }

    const existingPkgs = new Set(this.#apps.map(item => item.packageName))
    this.#nuking = parseNuking(nukeList)
    for (const app of this.#nuking) {
      if (existingPkgs.has(app.packageName)) continue
      existingPkgs.add(app.packageName)
      this.#apps.push({
        packageName: app.packageName,
        versionName: null,
        versionCode: null,
        appLabel: app.appLabel,
        isSystem: true,
        uid: null,
        nuked: false,
        pending: false,
      })
    }
    this.#savedNuking = this.#nuking.map(app => ({ ...app }))
    this.#updatePending()
  }

  #updatePending() {
    const nukingPkgs = new Set(this.#nuking.map(n => n.packageName))
    this.#apps.forEach(app => {
      const inNukingList = nukingPkgs.has(app.packageName)
      app.pending = app.nuked ? !inNukingList : inNukingList
    })
  }

  /** Waits for the app list to finish initializing. */
  async waitForReady() {
    await this.#ready
  }

  /** Re-reads all app state from disk (system apps, nuked list, pending list). */
  async refresh() {
    await this.#refresh()
  }

  /** Returns apps not in the current nuke list. */
  get systemAppList(): AppInfo[] {
    const nukingPkgs = new Set(this.#nuking.map(app => app.packageName))
    return this.#apps
      .filter(app => !nukingPkgs.has(app.packageName))
      .sort(byPendingThenLabel)
  }

  /** Returns apps in the current nuke list. */
  get nukedAppList(): AppInfo[] {
    const nukingPkgs = new Set(this.#nuking.map(app => app.packageName))
    return this.#apps
      .filter(app => nukingPkgs.has(app.packageName))
      .sort(byPendingThenLabel)
  }

  /** Pending nuked app list that will be nuked on next reboot. */
  get nukingAppList(): NukeInfo[] {
    return this.#nuking
  }

  /** 
   * Marks an app to be nuked or cancels the nuke.
   * @param packageName - The package name of the app.
   * @param isNuke - `true` to mark for nuke, `false` to cancel.
   */
  setNuke(packageName: string, isNuke: boolean) {
    const idx = this.#nuking.findIndex(n => n.packageName === packageName)
    const app = this.#apps.find(app => app.packageName === packageName)

    if (isNuke && idx === -1 && app) {
      this.#nuking.push({ packageName, appLabel: app.appLabel })
    } else if (!isNuke && idx !== -1) {
      this.#nuking.splice(idx, 1)
    }

    if (app) {
      const inNukingList = this.#nuking.some(n => n.packageName === packageName)
      app.pending = app.nuked ? !inNukingList : inNukingList
    }
  }

  /**
   * Marks a nuked app to be restored or cancels the restore.
   * @param packageName - The package name of the app.
   * @param isRestore - `true` to mark for restore, `false` to cancel.
   */
  setRestore(packageName: string, isRestore: boolean) {
    const idx = this.#nuking.findIndex(n => n.packageName === packageName)
    const app = this.#apps.find(app => app.packageName === packageName)

    if (isRestore && idx !== -1) {
      this.#nuking.splice(idx, 1)
    } else if (!isRestore && idx === -1 && app) {
      this.#nuking.push({ packageName, appLabel: app.appLabel })
    }

    if (app) {
      const inNukingList = this.#nuking.some(n => n.packageName === packageName)
      app.pending = app.nuked ? !inNukingList : inNukingList
    }
  }

  /** Writes the current nuking list to persistent storage. */
  async write() {
    if (!this.#writable) {
      this.#nuking = this.#savedNuking.map(app => ({ ...app }))
      this.#updatePending()
      return false
    }
    let previous = this.#savedNuking.map(app => ({ ...app }))
    let current: string
    try {
      // keep the saved path for apps already nuked (pm cant see them once
      // hidden, so keep it or it gets lost on rewrite)
      current = await file.readIfExists(`${this.#nukeListPath}`)
      previous = parseNuking(current)
    } catch {
      this.#nuking = previous
      this.#updatePending()
      this.#writable = false
      return false
    }

    try {
      const pathOf = new Map<string, string>()
      for (const l of current.split('\n')) {
        if (!l.trim() || l.startsWith('#') || l.startsWith('$')) continue
        const { packageName, apkPath } = parseNukeLine(l)
        pathOf.set(packageName, apkPath)
      }

      const lines = this.#nuking.map(n => `${n.packageName} ${pathOf.get(n.packageName) ?? ''} ${n.appLabel.replace(/\n/g, ' ')}`)
      await file.write(`${this.#nukeListPath}`, lines.join('\n'))
      this.#savedNuking = this.#nuking.map(app => ({ ...app }))
      return true
    } catch {
      this.#nuking = previous
      this.#updatePending()
      return false
    }
  }
}
