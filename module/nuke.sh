#!/bin/sh
# nuke.sh
# this is part of system app nuker
# system app nuker whiteout module creator
# this is modified from mountify's whiteout creator
# No warranty.
PATH=/data/adb/ap/bin:/data/adb/ksu/bin:/data/adb/magisk:$PATH
# tests run the script against a fake /data/adb under SAN_TEST_ROOT
MODDIR="$SAN_TEST_ROOT/data/adb/modules/system_app_nuker"
MODULE_UPDATE_DIR="$SAN_TEST_ROOT/data/adb/modules_update/system_app_nuker"
PERSIST_DIR="$SAN_TEST_ROOT/data/adb/system_app_nuker"
# nuke_list.txt is "<pkg> <path> <label>". pm path cant see nuked apps
# (theyre hidden by whiteouts), so the saved path is reused when pm fails
REMOVE_LIST="${REMOVE_LIST:-$PERSIST_DIR/nuke_list.txt}"
PM_UNINSTALLED="$PERSIST_DIR/pm_uninstalled.txt"

# import config
nuke_mode=whiteout_uninstall
CONFIG_FILE="${CONFIG_FILE:-$PERSIST_DIR/config.sh}"
[ -f "$CONFIG_FILE" ] && . "$CONFIG_FILE"
case "$nuke_mode" in
    whiteout_only|whiteout_uninstall|uninstall_only) ;;
    *) echo "invalid nuke mode: $nuke_mode" >&2; exit 1 ;;
esac

# special dirs
# handle this properly so this script can be used standalone
# so yeah, symlinks.
IFS="
"
# vendor partitions
targets="
odm
mi_ext
my_bigball
my_carrier
my_company
my_engineering
my_heytap
my_manifest
my_preload
my_product
my_region
my_reserve
my_stock"

# args handling
[ "$1" = "update" ] && update=true || update=false

# ----- functions -----

# whiteout creator
whiteout_create() {
    path="$1"
    case "$path" in
        /data|/data/*|/system/data|/system/data/*)
            echo "whiteouts cannot target /data: $path" >&2
            return 1
            ;;
    esac
    case "/$path/" in
        */../*|*/./*)
            echo "invalid whiteout path: $path" >&2
            return 1
            ;;
    esac
    echo "$path" | grep -q "^/system/" || path="/system$1"
    path=$(printf '%s\n' "$path" | sed 's|//*|/|g; s|/$||')
    # a whiteout on a partition root hides the whole partition. older webuis
    # could save one, so skip it instead of failing the rebuild.
    for part in "" system vendor product system_ext $targets; do
        if [ "$path" = "/system${part:+/$part}" ]; then
            echo "skipping whiteout on a partition root: $1" >&2
            return 0
        fi
    done
    target="$MODULE_UPDATE_DIR$path"
    mkdir -p "${target%/*}" || return 1
    chmod 755 "${target%/*}" || return 1
    rm -f "$target"
    if ! busybox mknod "$target" c 0 0; then
        echo "failed to create whiteout: $path" >&2
        return 1
    fi
    busybox chcon --reference="/system" "$target" || true
    # not really required, mountify() does NOT even copy the attribute but ok
    busybox setfattr -n trusted.overlay.whiteout -v y "$target" || true
    chmod 644 "$target" || return 1
}

normalize_whiteout_path() {
    case "$1" in
        /system/*) echo "$1" ;;
        /*) echo "/system$1" ;;
        *) echo "/system/$1" ;;
    esac
}

is_apk_path() {
    case "$1" in
        /data/app/*) return 1 ;;
        /*.apk) return 0 ;;
        *) return 1 ;;
    esac
}

# sets package_name, saved_path and label from a "<pkg> <path> <label>" line.
# lines from before 2.1 have no path column, so everything after pkg is label.
# old versions could save a bad path, keep it out of the label.
parse_list_line() {
    _ws_tab=$(printf '\t')
    line_rest="$1"
    while :; do
        case "$line_rest" in
            ' '*|"$_ws_tab"*) line_rest=${line_rest#?} ;;
            *) break ;;
        esac
    done
    package_name=${line_rest%%[ "$_ws_tab"]*}
    line_rest=${line_rest#"$package_name"}
    while :; do
        case "$line_rest" in
            ' '*|"$_ws_tab"*) line_rest=${line_rest#?} ;;
            *) break ;;
        esac
    done
    saved_path=${line_rest%%[ "$_ws_tab"]*}
    if is_apk_path "$saved_path"; then
        label=${line_rest#"$saved_path"}
        while :; do
            case "$label" in
                ' '*|"$_ws_tab"*) label=${label#?} ;;
                *) break ;;
            esac
        done
    elif [ "${saved_path#/}" != "$saved_path" ]; then
        label=${line_rest#"$saved_path"}
        while :; do
            case "$label" in
                ' '*|"$_ws_tab"*) label=${label#?} ;;
                *) break ;;
            esac
        done
        saved_path=""
    else
        label="$line_rest"
        saved_path=""
    fi
}

# only an app's own folder under app/ or priv-app/ is hidden whole. apks that sit
# in a shared folder like overlay/ or framework/ are hidden one file at a time,
# or every other apk there would vanish too.
whiteout_target() {
    dir="${1%/*}"
    case "${dir%/*}" in
        */app|*/priv-app) echo "$dir" ;;
        *) echo "$1" ;;
    esac
}

get_apk_path() {
    pm path "$1" </dev/null 2>/dev/null |
        sed -n 's|^package:\(/.*\.apk\)$|\1|p' |
        head -n1
}

get_factory_apk_path() {
    pm list packages -f -s -u --factory-only "$1" </dev/null 2>/dev/null |
        awk -F= -v pkg="$1" '$NF == pkg {
            sub(/^package:/, "", $1)
            if ($1 ~ /^\/.*\.apk$/) {
                print $1
                exit
            }
        }'
}

# a restore drops the line, so re-nuking before the reboot needs the path
# from the boot snapshot, since the old whiteout still hides the app from pm
old_apk_path() {
    [ -f "$REMOVE_LIST.old" ] || return 0
    awk -v pkg="$1" '$1 == pkg && $2 ~ /^\/.*\.apk$/ && $2 !~ /^\/data\// { print $2; exit }' "$REMOVE_LIST.old"
}

uninstall_for_user() {
    [ "$nuke_mode" = whiteout_only ] && return 0
    package_name="$1"
    pm list packages "$package_name" </dev/null 2>/dev/null | grep -qx "package:$package_name" || return 0
    pm uninstall --user 0 "$package_name" </dev/null >/dev/null 2>&1
}

# reinstall apps pm uninstalled earlier that are no longer in the list. they are not in
# .old yet, so the usual restore skips them.
reinstall_unlisted() {
    [ -f "$PM_UNINSTALLED" ] || return 0
    unlisted=$({
        [ -f "$REMOVE_LIST" ] && cat "$REMOVE_LIST"
        printf '\n##SAN_SPLIT##\n'
        cat "$PM_UNINSTALLED"
    } | awk '
        $0 == "##SAN_SPLIT##" { second = 1; next }
        !second { if ($0 !~ /^$|^#/) listed[$1] = 1; next }
        NF && !($1 in listed) { print $1 }
    ')
    for pkg in $unlisted; do
        pm install-existing "$pkg" </dev/null >/dev/null 2>&1
    done
}

# uninstall listed apps for user 0 so they disappear before the reboot. -k keeps their
# data, like a whiteout does. the whiteout takes over at boot.
pm_uninstall_listed() {
    [ "$nuke_mode" = whiteout_uninstall ] || return 0
    for pkg in $(grep -Ev "^$|^#" "$REMOVE_LIST" 2>/dev/null | awk '{print $1}'); do
        pm list packages "$pkg" </dev/null 2>/dev/null | grep -qx "package:$pkg" || continue
        pm uninstall -k --user 0 "$pkg" </dev/null >/dev/null 2>&1 && echo "$pkg" >> "$PM_UNINSTALLED"
    done
}

replace_file() {
    source_file="$1"
    target_file="$2"
    temp_file="$target_file.tmp.$$"
    if [ -f "$source_file" ]; then
        cp -f "$source_file" "$temp_file" || { rm -f "$temp_file"; return 1; }
    else
        : > "$temp_file" || return 1
    fi
    mv -f "$temp_file" "$target_file" || { rm -f "$temp_file"; return 1; }
}

# a whiteout with no owner hid a pre-2.1 app whose path couldnt be recovered.
# dropping it lets service.sh uninstall that app for user 0 at boot.
preserve_whiteouts() {
    [ -d "$MODDIR" ] || return 0
    existing=$(find "$MODDIR" -type c 2>/dev/null)
    [ -n "$existing" ] || return 0
    kept=$({
        printf '##SAN_CUR_LIST##\n'
        [ -f "$REMOVE_LIST" ] && cat "$REMOVE_LIST"
        printf '\n##SAN_OLD_LIST##\n'
        [ -f "$REMOVE_LIST.old" ] && cat "$REMOVE_LIST.old"
        printf '\n##SAN_CUR_RAW##\n'
        [ -f "$PERSIST_DIR/raw_whiteouts.txt" ] && cat "$PERSIST_DIR/raw_whiteouts.txt"
        printf '\n##SAN_OLD_RAW##\n'
        [ -f "$PERSIST_DIR/raw_whiteouts.txt.old" ] && cat "$PERSIST_DIR/raw_whiteouts.txt.old"
        printf '\n##SAN_EXISTING##\n%s\n' "$existing"
    } | awk -v moddir="$MODDIR" '
        function norm(p) {
            if (p ~ /^\/system\//) return p
            if (p ~ /^\//) return "/system" p
            return "/system/" p
        }
        function is_apk(p) {
            return p ~ /^\/.*\.apk$/ && p !~ /^\/data\/app\//
        }
        function target_of(p,   d, par) {
            d = p; sub(/\/[^\/]*$/, "", d)
            par = d; sub(/\/[^\/]*$/, "", par)
            return (par ~ /\/(app|priv-app)$/) ? d : p
        }
        $0 == "##SAN_CUR_LIST##" { sec = 1; next }
        $0 == "##SAN_OLD_LIST##" { sec = 2; next }
        $0 == "##SAN_CUR_RAW##"  { sec = 3; next }
        $0 == "##SAN_OLD_RAW##"  { sec = 4; next }
        $0 == "##SAN_EXISTING##" { sec = 5; next }
        sec < 5 && ($0 == "" || $0 ~ /^#/) { next }
        sec == 1 {
            cur_pkg[$1] = 1
            if (is_apk($2)) cur_target[norm(target_of($2))] = 1
            next
        }
        sec == 2 {
            if (is_apk($2) && !($1 in cur_pkg)) restored_app[norm(target_of($2))] = 1
            next
        }
        sec == 3 { cur_raw[norm($0)] = 1; next }
        sec == 4 { old_raw[norm($0)] = 1; next }
        sec == 5 {
            if ($0 == "") next
            w = $0
            if (index(w, moddir) == 1) w = substr(w, length(moddir) + 1)
            w = norm(w)
            if ((w in old_raw) && !(w in cur_raw)) next
            if (w in restored_app) next
            if ((w in cur_target) || (w in cur_raw)) print w
        }
    ') || return 1
    while IFS= read -r whiteout; do
        [ -n "$whiteout" ] || continue
        whiteout_create "$whiteout" > /dev/null || return 1
    done <<EOF
$kept
EOF
}

# update from saved paths without asking pm about apps it cant see
nuke_saved_apps() {
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            ""|\#*) continue ;;
        esac
        parse_list_line "$line"
        is_apk_path "$saved_path" && { whiteout_create "$(whiteout_target "$saved_path")" > /dev/null || return 1; }
        # with the system apk hidden, a /data/app update is a plain user app
        if ! is_apk_path "$saved_path"; then
            uninstall_for_user "$package_name" || return 1
        else
            case "$(get_apk_path "$package_name")" in
                /data/app*) uninstall_for_user "$package_name" || return 1 ;;
            esac
        fi
    done < "$REMOVE_LIST"
}

# android drops a hidden system app from packages.xml, but its package parser
# cache entry stays. it holds the package name, then the apk path prefixed by
# its length, and that length shows up as one printable char when it falls in
# range. the format is internal and an OTA can wipe it, so a package found
# nowhere or at two system paths gets no path.
cached_apk_paths() {
    {
        for cache in /data/system/package_cache/*/*; do
            [ -f "$cache" ] || continue
            printf '\nSAN_CACHE_BOUNDARY\n'
            cat "$cache"
        done
    } | tr -d '\000' | tr -c 'A-Za-z0-9._/-' '\n' |
        awk -v want="$1" '
            BEGIN {
                n = split(want, w, " "); for (i = 1; i <= n; i++) wanted[w[i]] = 1
                for (i = 32; i < 127; i++) chr[i] = sprintf("%c", i)
            }
            $0 == "SAN_CACHE_BOUNDARY" { prev = ""; done_file = 0; next }
            done_file { next }
            /\/[A-Za-z0-9._\/-]*\.apk$/ {
                i = index($0, "/")
                head = substr($0, 1, i - 1)
                apk = substr($0, i)
                # a 47 char path has "/" as its length char, so it looks like "//..."
                if (substr(apk, 2, 1) == "/") apk = substr(apk, 2)
                else if (head != "" && substr(head, length(head)) == chr[length(apk)]) head = substr(head, 1, length(head) - 1)
                if (head == "") head = prev
                if (head in wanted) print head " " apk
                done_file = 1
                next
            }
            NF { prev = $0 }' |
        sort -u | awk '$2 !~ /^\/data\// { n[$1]++; path[$1] = $2 } END { for (p in n) if (n[p] == 1) print p " " path[p] }'
}

# pre-2.1 lists have no apk path, and pm cant report it once a whiteout hides
# the app. without one, the app can only be uninstalled for user 0.
recover_legacy_paths() {
    pathless=$(cat "$REMOVE_LIST" "$REMOVE_LIST.old" 2>/dev/null | grep -Ev '^$|^#' |
        awk '$2 !~ /^\/.*\.apk$/ || $2 ~ /^\/data\// { print $1 }' | sort -u | tr '\n' ' ')
    [ -n "$pathless" ] || return 0
    found=$(cached_apk_paths "$pathless" | tr '\n' ' ')
    [ -n "$found" ] || return 0
    for list in "$REMOVE_LIST" "$REMOVE_LIST.old"; do
        [ -f "$list" ] || continue
        list_tmp="$list.recover.$$"
        awk -v found="$found" '
            BEGIN { n = split(found, f, " "); for (i = 1; i < n; i += 2) path[f[i]] = f[i + 1] }
            /^$/ || /^#/ || !($1 in path) || ($2 ~ /^\/.*\.apk$/ && $2 !~ /^\/data\//) { print; next }
            {
                label = $0
                sub(/^[^ ]* */, "", label)
                if ($2 ~ /^\//) sub(/^[^ ]* */, "", label)
                print $1 " " path[$1] " " label
            }' "$list" > "$list_tmp" || { rm -f "$list_tmp"; return 1; }
        mv -f "$list_tmp" "$list" || { rm -f "$list_tmp"; return 1; }
    done
}

# fill missing paths while newly selected apps are still visible
prepare_nuke_list() {
    [ -s "$REMOVE_LIST" ] || return 0
    list_tmp="$REMOVE_LIST.tmp.$$"
    system_pkgs="
$(pm list packages -s </dev/null)
"

    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            ""|\#*) echo "$line" || { rm -f "$list_tmp"; return 1; }; continue ;;
        esac

        parse_list_line "$line"
        [ -n "$saved_path" ] || saved_path=$(old_apk_path "$package_name")
        apk_path=$(get_apk_path "$package_name")
        factory_path=""
        case "$apk_path" in
            /data/app*) is_data_apk=true ;;
            *) is_data_apk=false ;;
        esac
        if [ "$is_data_apk" = true ] || [ -z "$saved_path" ]; then
            factory_path=$(get_factory_apk_path "$package_name")
            is_apk_path "$factory_path" && saved_path="$factory_path"
        fi
        case "$system_pkgs" in
            *"
package:$package_name
"*) is_sys_pkg=true ;;
            *) is_sys_pkg=false ;;
        esac
        if [ "$is_data_apk" = true ] && [ "$is_sys_pkg" = true ]; then
            if [ "$update" = true ] && [ "$nuke_mode" != whiteout_only ]; then
                pm uninstall-system-updates "$package_name" </dev/null >/dev/null 2>&1 || true
                apk_path=$(get_apk_path "$package_name")
                case "$apk_path" in
                    /data/app*)
                        uninstall_for_user "$package_name" || { rm -f "$list_tmp"; return 1; }
                        apk_path=""
                        ;;
                esac
                [ -n "$apk_path" ] || apk_path="$saved_path"
            else
                if [ -n "$saved_path" ]; then
                    echo "$package_name $saved_path $label" || { rm -f "$list_tmp"; return 1; }
                else
                    echo "$package_name  $label" || { rm -f "$list_tmp"; return 1; }
                fi
                continue
            fi
        fi

        if [ -z "$apk_path" ]; then
            if [ -n "$saved_path" ]; then
                echo "$package_name $saved_path $label" || { rm -f "$list_tmp"; return 1; }
                continue
            fi
            echo "$package_name  $label" || { rm -f "$list_tmp"; return 1; }
            continue
        fi
        # the old whiteout hides the system apk, so pm only sees the /data/app update
        case "$apk_path" in
            /data/app*)
                echo "$package_name $saved_path $label" || { rm -f "$list_tmp"; return 1; }
                continue
                ;;
        esac

        echo "$package_name $apk_path $label" || { rm -f "$list_tmp"; return 1; }
    done < "$REMOVE_LIST" > "$list_tmp" || { rm -f "$list_tmp"; return 1; }

    mv -f "$list_tmp" "$REMOVE_LIST" || { rm -f "$list_tmp"; return 1; }
}

# nuke app from REMOVE_LIST
nuke_system_apps() {
    restore_success="true"
    total=$(grep -Ev "^$|^#" "$REMOVE_LIST" | wc -l)
    list_tmp="$REMOVE_LIST.tmp.$$"

    system_pkgs="
$(pm list packages -s </dev/null)
"

    if [ "$nuke_mode" = uninstall_only ]; then
        for package_name in $(grep -Ev "^$|^#" "$REMOVE_LIST" | awk '{print $1}'); do
            case "$system_pkgs" in
                *"
package:$package_name
"*)
                    case "$(get_apk_path "$package_name")" in
                        /data/app*) pm uninstall-system-updates "$package_name" </dev/null >/dev/null 2>&1 || true ;;
                    esac
                    ;;
            esac
            if pm list packages "$package_name" </dev/null 2>/dev/null | grep -qx "package:$package_name"; then
                echo "$package_name" >> "$PM_UNINSTALLED" || return 1
                pm uninstall --user 0 "$package_name" </dev/null >/dev/null 2>&1
            fi
            # already uninstalled apps fail too, so check the result instead
            if pm list packages "$package_name" </dev/null 2>/dev/null | grep -qx "package:$package_name"; then
                echo "cant uninstall $package_name" >&2
                restore_success="false"
            fi
        done
    else
        # whiteout creation. the list is "<pkg> <path> <label>" — rewrite it
        # with fresh paths when pm can see the app, keep the saved path
        # otherwise (nuked apps are hidden by whiteouts so pm fails)
        # webui writes the list without a trailing newline, append one or the
        # last app never gets processed
        while IFS= read -r line || [ -n "$line" ]; do
            case "$line" in
                ""|\#*) echo "$line" || { rm -f "$list_tmp"; return 1; }; continue ;;
            esac
            parse_list_line "$line"
            apk_path=$(get_apk_path "$package_name")
            case "$apk_path" in
                /data/app*)
                    if [ "$nuke_mode" != whiteout_only ]; then
                        case "$system_pkgs" in
                            *"
package:$package_name
"*)
                                pm uninstall-system-updates "$package_name" </dev/null >/dev/null 2>&1 || true
                                apk_path=$(get_apk_path "$package_name")
                                ;;
                        esac
                    fi
                    ;;
            esac
            case "$apk_path" in
                /data/app*)
                    factory_path=$(get_factory_apk_path "$package_name")
                    is_apk_path "$factory_path" && saved_path="$factory_path"
                    uninstall_for_user "$package_name" || { rm -f "$list_tmp"; return 1; }
                    apk_path=""
                    ;;
            esac
            [ -n "$apk_path" ] || apk_path="$saved_path"
            if [ "$apk_path" != "" ]; then
                if ! whiteout_create "$(whiteout_target "$apk_path")" > /dev/null; then
                    rm -f "$list_tmp"
                    return 1
                fi
            elif [ "$nuke_mode" = whiteout_only ]; then
                echo "no system APK path for $package_name, left visible" >&2
            elif ! uninstall_for_user "$package_name"; then
                echo "cant uninstall $package_name" >&2
                rm -f "$list_tmp"
                return 1
            fi
            echo "$package_name $apk_path $label" || { rm -f "$list_tmp"; return 1; }
        done < "$REMOVE_LIST" > "$list_tmp" || { rm -f "$list_tmp"; return 1; }
        mv -f "$list_tmp" "$REMOVE_LIST" || { rm -f "$list_tmp"; return 1; }
    fi

    # when nuke_mode=uninstall_only and restore_success=false means user has enabled uninstall only mode
    #but the last nuked app doens't exist yet
    # this means a reboot is required to restore first then only pm install-existing can work immediately
    # showing "Uninstall only mode detected" to stdout allows webui to skip the reboot button
    if [ -f "$REMOVE_LIST.old" ]; then
        restored_pkgs=$({
            [ -f "$REMOVE_LIST" ] && cat "$REMOVE_LIST"
            printf '\n##SAN_SPLIT##\n'
            cat "$REMOVE_LIST.old"
        } | awk '
            $0 == "##SAN_SPLIT##" { second = 1; next }
            !second { if ($0 !~ /^$|^#/) cur[$1] = 1; next }
            !/^$|^#/ && !($1 in cur) { print $1 }
        ')
        for pkg in $restored_pkgs; do
            pm install-existing "$pkg" </dev/null >/dev/null 2>&1 || restore_success="false"
            pm enable "$pkg" </dev/null >/dev/null 2>&1 || restore_success="false"
        done
    fi
    if [ "$nuke_mode" = uninstall_only ] && [ "$restore_success" = "true" ]; then
        echo "[-] Uninstall only mode detected"
        [ ! -f "$REMOVE_LIST" ] || replace_file "$REMOVE_LIST" "$REMOVE_LIST.old" || return 1
    fi

    echo "[-] Nuking complete: $total apps processed"
}

# this function install dummy.zip
# dummy.zip would call this script again
install_dummy() {
    case $current_manager in
        APATCH)
            apd module install "$MODDIR/dummy.zip" && installed=true
            ;;
        KSU)
            ksud module install "$MODDIR/dummy.zip" && installed=true
            ;;
        MAGISK)
            magisk --install-module "$MODDIR/dummy.zip" && installed=true
            ;;
        *)
            echo "am I trippin or you are using some unknown root manager?"
            return 1
            ;;
    esac

    # verify installation
    if [ "$installed" = true ]; then
        # managers apply modules_update at boot without the update flag, and kernelsu
        # will not open the webui while it exists. a hot install leaves none behind.
        rm -f "$MODDIR/update"
        return 0
    else
        echo "dummy installation failed" >&2
        return 1
    fi
}

# ----- if called from webui -----

# lets have customize.sh of dummy.zip call us.
if [ ! "$DUMMYZIP" = "true" ] && [ ! "$update" = true ]; then
    for list in "$REMOVE_LIST" "$PERSIST_DIR/raw_whiteouts.txt"; do
        [ -f "$list.boot" ] || replace_file "$list.old" "$list.boot" || exit 1
        [ -f "$list.last" ] || replace_file "$list.old" "$list.last" || exit 1
        replace_file "$list.last" "$list.last.rollback" || exit 1
        replace_file "$list.old" "$list.old.rollback" || exit 1
    done
    staged_backup="$PERSIST_DIR/staged_rollback"
    rm -rf "$staged_backup"
    if [ -d "$MODULE_UPDATE_DIR" ]; then
        mv "$MODULE_UPDATE_DIR" "$staged_backup" || exit 1
        if ! mkdir -p "$MODULE_UPDATE_DIR" || ! cp -a "$staged_backup/." "$MODULE_UPDATE_DIR/"; then
            rm -rf "$MODULE_UPDATE_DIR"
            mv "$staged_backup" "$MODULE_UPDATE_DIR"
            exit 1
        fi
    fi
    # publish snapshots before ksud can swap the module, so no fallible state
    # writes after a successful hot install can trigger a false rollback.
    if prepare_nuke_list &&
        replace_file "$REMOVE_LIST" "$REMOVE_LIST.last" &&
        replace_file "$PERSIST_DIR/raw_whiteouts.txt" "$PERSIST_DIR/raw_whiteouts.txt.last" &&
        install_dummy; then
        rm -rf "$staged_backup"
        rm -f "$REMOVE_LIST.last.rollback" "$PERSIST_DIR/raw_whiteouts.txt.last.rollback" "$REMOVE_LIST.old.rollback" "$PERSIST_DIR/raw_whiteouts.txt.old.rollback"
        exit 0
    fi
    rm -rf "$MODULE_UPDATE_DIR"
    if [ -d "$staged_backup" ]; then
        mkdir -p "${MODULE_UPDATE_DIR%/*}" && mv "$staged_backup" "$MODULE_UPDATE_DIR" || exit 1
    fi
    for list in "$REMOVE_LIST" "$PERSIST_DIR/raw_whiteouts.txt"; do
        replace_file "$list.last.rollback" "$list.last" || exit 1
        replace_file "$list.last" "$list" || exit 1
        replace_file "$list.old.rollback" "$list.old" || exit 1
        rm -f "$list.last.rollback" "$list.old.rollback"
    done
    reinstall_unlisted
    exit 1
fi

if [ "$update" = true ]; then
    recover_legacy_paths || exit 1
    prepare_nuke_list || exit 1
fi

# ----- main script -----
# revamped routine
# here we copy over all the module files to modules_update folder.
# this is better than deleting system over and over
# also this way manager handles the update.
# this can avoid persistence issues too

# create folder if it doesnt exist and copy selinux context
if [ ! -d "$MODULE_UPDATE_DIR" ]; then
    mkdir -p "$MODULE_UPDATE_DIR" || exit 1
fi
busybox chcon --reference="/system" "$MODULE_UPDATE_DIR" || true

# if not update
if [ "$update" != true ]; then
    # copy module content, this also copy all scripts and module.prop
    # only copy content if module files was not copied yet
    # this ensure updated files are not overwritten
    if [ ! -f "$MODULE_UPDATE_DIR/nuke.sh" ]; then
        cp -Lrf "$MODDIR"/* "$MODULE_UPDATE_DIR" || exit 1
    fi

    # flag module for update
    # check if module already flagged for update
    [ ! -f "$MODDIR/update" ] && touch "$MODDIR/update"
fi

# cleanup all old setup
for item in system system_ext vendor product update $targets; do
    rm -rf "$MODULE_UPDATE_DIR/$item"
done

if [ "$DUMMYZIP" = true ] && [ "$nuke_mode" != uninstall_only ]; then
    preserve_whiteouts || exit 1
fi
if [ "$update" = true ] && [ "$nuke_mode" != uninstall_only ]; then
    preserve_whiteouts || exit 1
    if [ -s "$REMOVE_LIST" ]; then
        nuke_saved_apps || exit 1
    fi
elif [ -s "$REMOVE_LIST" ]; then
    nuke_system_apps || exit 1
fi
if [ "$DUMMYZIP" = true ] && [ "$nuke_mode" != uninstall_only ]; then
    reinstall_unlisted
    pm_uninstall_listed
fi

# handle raw whiteout
if [ -f "$PERSIST_DIR/raw_whiteouts.txt" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
        case "$line" in
            ""|\#*) continue ;;
        esac
        whiteout_create "$line" > /dev/null || exit 1
    done < "$PERSIST_DIR/raw_whiteouts.txt"
fi

# handle vendor partitions
for part in $targets; do
    if [ -d "$MODULE_UPDATE_DIR/system/$part" ] && [ ! -L "/$part" ]; then
        echo "[-] Handling partition /$part"
        mv -f "$MODULE_UPDATE_DIR/system/$part" "$MODULE_UPDATE_DIR/$part" || exit 1
        ln -sf "../$part" "$MODULE_UPDATE_DIR/system/$part" || exit 1
    fi
done

# EOF
