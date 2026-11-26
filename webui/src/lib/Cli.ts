import { exec, toast } from 'kernelsu-alt'
import { File } from './File'
import { shellQuote } from './shell'
import { t } from 'i18next'
import { MOD_DIR, PERSIST_DIR } from '../constant'
import type { useSnackBar } from '../components/SnackBar'

export type BackupStatus = 'available' | 'absent' | 'error'
export interface RecoveryExclusions {
  packages: string[]
  paths: string[]
}

export class Cli {
  static #operationLog: string | null = null

  static async readOperationLog(): Promise<string> {
    return this.#operationLog ?? File.readIfExists(`${PERSIST_DIR}/last-operation.log`)
  }

  static openOperationLog() {
    window.dispatchEvent(new Event('san-operation-log'))
  }

  static async isLateLoaded(): Promise<boolean> {
    const { errno, stdout } = await exec('PATH=/data/adb/ksu/bin:$PATH; command -v ksud >/dev/null || exit 0; ksud debug info 2>/dev/null')
    if (errno !== 0) throw new Error('Could not read KernelSU load state')
    return /^late_load: true$/m.test(stdout)
  }

  static async nuke(
    show: ReturnType<typeof useSnackBar>['show'],
    options: { configChanged?: boolean, previousConfig?: string } = {},
  ): Promise<boolean> {
    this.#operationLog = null
    const failure = () => show(t('nuke.failed'), false, 0, {
      text: t('global.details'), callback: () => Cli.openOperationLog(),
    })
    const previousConfig = options.previousConfig ?? ''
    let result: Awaited<ReturnType<typeof exec>>
    try {
      // spawn emits a host error before its listener exists, exec rejects instead.
      result = await exec(`PATH=/data/adb/ap/bin:/data/adb/ksu/bin:/data/adb/magisk:$PATH
        log=${shellQuote(`${PERSIST_DIR}/last-operation.log`)}
        : > "$log" || exit 1
        cfg=${shellQuote(`${PERSIST_DIR}/config.sh`)}
        boot_cfg=${shellQuote(`${PERSIST_DIR}/config.sh.boot`)}
        apps=${shellQuote(`${PERSIST_DIR}/nuke_list.txt`)}
        apps_old=${shellQuote(`${PERSIST_DIR}/nuke_list.txt.old`)}
        raw=${shellQuote(`${PERSIST_DIR}/raw_whiteouts.txt`)}
        raw_old=${shellQuote(`${PERSIST_DIR}/raw_whiteouts.txt.old`)}
        reboot_flag=${shellQuote(`${PERSIST_DIR}/reboot_required`)}
        if [ ! -f "$boot_cfg" ]; then
          if [ -n ${shellQuote(previousConfig)} ]; then
            printf '%s\\n' ${shellQuote(previousConfig)} > "$boot_cfg.new.$$" && mv -f "$boot_cfg.new.$$" "$boot_cfg" 2>/dev/null || rm -f "$boot_cfg.new.$$"
          elif [ "${options.configChanged ? 'true' : 'false'}" != true ] && [ -f "$cfg" ]; then
            cp -f "$cfg" "$boot_cfg.new.$$" && mv -f "$boot_cfg.new.$$" "$boot_cfg" 2>/dev/null || rm -f "$boot_cfg.new.$$"
          fi
        fi
        busybox nsenter -t1 -m ${MOD_DIR}/nuke.sh > "$log" 2>&1
        status=$?
        needs_reboot=false
        if [ "$status" -eq 0 ]; then
          norm_cfg() { [ -f "$1" ] && awk -F= '/^[[:space:]]*(nuke_mode|mounting_mode)=/ {gsub(/[[:space:]]/, ""); print}' "$1" | sort; }
          norm_apps() { [ -f "$1" ] && awk 'NF && $1 !~ /^[#$]/ {print $1}' "$1" | sort -u; }
          norm_raw() { [ -f "$1" ] && awk 'NF && $0 !~ /^[[:space:]]*[#$]/ {sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, ""); print}' "$1" | sort -u; }
          if [ -f "$cfg" ] && [ -f "$boot_cfg" ] && [ "$(norm_cfg "$cfg")" != "$(norm_cfg "$boot_cfg")" ]; then
            needs_reboot=true
          elif [ "${options.configChanged ? 'true' : 'false'}" = true ] && [ ! -f "$boot_cfg" ]; then
            needs_reboot=true
          fi
          if [ "$(norm_apps "$apps")" != "$(norm_apps "$apps_old")" ] || [ "$(norm_raw "$raw")" != "$(norm_raw "$raw_old")" ]; then
            needs_reboot=true
          fi
          if [ "$needs_reboot" = true ]; then
            touch "$reboot_flag"
          else
            rm -f "$reboot_flag"
          fi
        fi
        cat "$log"
        if [ "$status" -eq 0 ]; then
          if [ "$needs_reboot" = true ]; then
            echo '[SAN] Reboot required'
          else
            echo '[SAN] No reboot required'
          fi
        fi
        exit "$status"`)
    } catch (error) {
      this.#operationLog = error instanceof Error ? error.message : String(error)
      failure()
      return false
    }
    this.#operationLog = [result.stdout, result.stderr].filter(Boolean).join('\n')
    if (result.errno !== 0) {
      failure()
      return false
    }
    const noReboot = result.stdout.includes('[SAN] No reboot required') ||
      (result.stdout.includes('Uninstall only mode') && !result.stdout.includes('[SAN] Reboot required'))
    if (noReboot) {
      show(t('nuke.success_no_reboot'))
    } else {
      show(t('nuke.success'), true, 5000, {
        text: t('nuke.reboot'),
        callback: () => Cli.requestReboot(),
      })
    }
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('san-nuke-applied'))
    return true
  }

  static requestReboot() {
    window.dispatchEvent(new Event('san-reboot'))
  }

  static reboot(show: ReturnType<typeof useSnackBar>['show']) {
    // a late-loaded kernelsu is gone after a full reboot, so soft reboot like its manager does
    exec(`
      PATH=/data/adb/ksu/bin:$PATH
      if ksud debug info 2>/dev/null | grep -q '^late_load: true'; then
        ksud soft-reboot
      else
        svc power reboot || reboot
      fi
    `).then(({errno, stderr}) => {
      if (errno != 0) show(t('nuke.reboot_error', { stderr }), false)
    })
  }

  static async restore(restore: boolean = true, excluded?: RecoveryExclusions): Promise<boolean> {
    try {
      const { errno } = await exec(`
      for f in ${PERSIST_DIR}/*.bak; do
        [ -f "$f" ] || continue
        ${restore ? `
          target="\${f%.bak}"
          tmp="$target.restore.$$"
          case "$f" in
            */nuke_list.txt.bak) kind=app; set -- ${(excluded?.packages ?? []).map(shellQuote).join(' ')} ;;
            */raw_whiteouts.txt.bak) kind=path; set -- ${(excluded?.paths ?? []).map(shellQuote).join(' ')} ;;
            *) set -- ;;
          esac
          if [ "$#" -eq 0 ]; then
            cp -f "$f" "$tmp" || { rm -f "$tmp"; exit 1; }
          else
            (
              while IFS= read -r line || [ -n "$line" ]; do
                key="$line"
                [ "$kind" != app ] || key="\${line%% *}"
                skip=false
                for exclusion do
                  [ "$key" != "$exclusion" ] || skip=true
                done
                [ "$skip" = true ] || printf '%s\\n' "$line" || exit 1
              done < "$f"
            ) > "$tmp" || { rm -f "$tmp"; exit 1; }
          fi
          mv -f "$tmp" "$target" || { rm -f "$tmp"; exit 1; }
        ` : `rm -f "$f" || exit 1`}
      done;
    `)
      return errno === 0
    } catch {
      return false
    }
  }

  static async needRestore(): Promise<BackupStatus> {
    try {
      const dirExist = await File.isDirectory(PERSIST_DIR)
      if (!dirExist) {
        await File.createDirectory(PERSIST_DIR)
        return 'absent'
      }
      const ps = await exec(`[ -f ${PERSIST_DIR}/nuke_list.txt.bak ] || [ -f ${PERSIST_DIR}/raw_whiteouts.txt.bak ]`)
      return ps.errno === 0 ? 'available' : 'absent'
    } catch {
      return 'error'
    }
  }

  static openLink(url: string) {
    toast(`Redirecting to ${url}`)
    setTimeout(() => {
      exec(`am start -a android.intent.action.VIEW -d ${shellQuote(url)}`)
        .then(({ errno }) => {
          if (errno !== 0) window.open(url, '_blank')
        })
        .catch(() => window.open(url, '_blank'))
    }, 100)
  }
}
