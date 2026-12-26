MODDIR="/data/adb/modules/system_app_nuker"
PERSIST_DIR="/data/adb/system_app_nuker"
REMOVE_LIST="$PERSIST_DIR/nuke_list.txt"
RAW_LIST="$PERSIST_DIR/raw_whiteouts.txt"

# import config
mounting_mode=0
magic_mount=true
nuke_mode=whiteout_uninstall
[ -f "$PERSIST_DIR/config.sh" ] && . $PERSIST_DIR/config.sh

# === FUNCTIONS ===

# update module description
update_description() {
    status="$1"
    
    if [ -z "$string" ]; then # if not exist yet
        # base description
        string="WebUI-based debloater and whiteout creator"
        
        # count nuked apps (fallback to 0 if file missing or grep fails)
        total=0
        if [ -f "$REMOVE_LIST" ]; then
            total=$(grep -cEv "^$|^#" "$REMOVE_LIST" 2>/dev/null) || total=0
        fi
        
        # fallback if grep somehow returns blank
        if [ -z "$total" ]; then
            total=0
        fi
        
        # pluralize
        suffix=""
        if [ "$total" -ne 1 ]; then
            suffix="s"
        fi
        
        # add nuked app count
        string="$string | 💥 nuked: $total app$suffix"
        
        # detect and validate mount mode
        if [ "$mounting_mode" = "0" ]; then
            string="$string | ⚙️ mount mode: default"
            if [ "$magic_mount" = "true" ]; then
                # check if manager mount is disabled
                if { [ "$KSU_NEXT" = "true" ] && [ "$KSU_VER_CODE" -lt 22098 ] && [ -f "/data/adb/ksu/.nomount" ]; } || \
                    { [ "$APATCH" = "true" ] && [ -f "/data/adb/ap/.litemode_enable" ]; }; then
                    string="[ERROR] .nomount or .litemode_enable on magic mount"
                fi
            fi
        elif [ "$mounting_mode" = "1" ]; then
            # check if tmpfs xattrs is available (only required when magic_mount is true)
            if [ "$magic_mount" = "true" ]; then
                MNT_FOLDER=""
                [ -w /mnt ] && MNT_FOLDER=/mnt
                [ -w /mnt/vendor ] && MNT_FOLDER=/mnt/vendor
                testfile="$MNT_FOLDER/tmpfs_xattr_testfile"
                rm $testfile > /dev/null 2>&1
                busybox mknod "$testfile" c 0 0 > /dev/null 2>&1
                if busybox setfattr -n trusted.overlay.whiteout -v y "$testfile" > /dev/null 2>&1 ; then
                    rm $testfile > /dev/null 2>&1
                    string="$string | 🧰 mount mode: mountify standalone script"
                else
                    rm $testfile > /dev/null 2>&1
                    string="[ERROR] mountify standalone mode requires tmpfs xattr support or overlayfs manager"
                fi
            else
                string="$string | 🧰 mount mode: mountify standalone script (overlayfs)"
            fi
        elif [ "$mounting_mode" = "2" ]; then
            # mode 2 covers both: KSU metamodule and the mountify module — treated identically
            string="$string | 🧰 mount mode: metamodule or mountify module"
        fi
    fi
    
    # add status if provided
    if [ -n "$status" ]; then
        string="$string | $status"
    fi
    
    # set module description - escape special characters for sed
    escaped_string=$(printf '%s\n' "description=$string" | sed 's/[\/&\\]/\\&/g')
    sed -i "s/^description=.*/$escaped_string/" "$MODDIR/module.prop"
}

# === MAIN SCRIPT ===

# -- set module description --

# set initial description
update_description

# wait for boot completed
until [ "$(getprop sys.boot_completed)" = "1" ]; do
    sleep 1
done

# make sure persist dir exist
[ ! -d "$PERSIST_DIR" ] && mkdir -p "$PERSIST_DIR"

# copy the list this boot mounted, so WebUI edits made after boot stay pending
APPLIED="$PERSIST_DIR/nuke_list.txt.applied"
{ [ -f "$REMOVE_LIST" ] || touch "$REMOVE_LIST"; } && cp -f "$REMOVE_LIST" "$APPLIED" || exit 1

# reset bootcount
echo "BOOTCOUNT=0" > "$PERSIST_DIR/count.sh"
chmod 755 "$PERSIST_DIR/count.sh"

# this make sure that restored app is back
FAILED_RESTORES="$PERSIST_DIR/restore_failed.tmp"
rm -f "$FAILED_RESTORES"
if [ -s "$REMOVE_LIST.old" ]; then
    restored_lines=$({
        [ -f "$APPLIED" ] && cat "$APPLIED"
        printf '\n##SAN_SPLIT##\n'
        cat "$REMOVE_LIST.old"
    } | awk '
        $0 == "##SAN_SPLIT##" { second = 1; next }
        !second { if ($0 !~ /^$|^#/) applied[$1] = 1; next }
        !/^$|^#/ && !($1 in applied) { print }
    ')
    if [ -n "$restored_lines" ]; then
        _ws_tab=$(printf '\t')
        printf '%s\n' "$restored_lines" | while IFS= read -r old_line || [ -n "$old_line" ]; do
            _trimmed="$old_line"
            while :; do
                case "$_trimmed" in
                    ' '*|"$_ws_tab"*) _trimmed=${_trimmed#?} ;;
                    *) break ;;
                esac
            done
            pkg=${_trimmed%%[ "$_ws_tab"]*}
            restore_success=true
            pm install-existing "$pkg" </dev/null >/dev/null 2>&1 || restore_success=false
            pm enable "$pkg" </dev/null >/dev/null 2>&1 || restore_success=false
            [ "$restore_success" = true ] || echo "$old_line" >> "$FAILED_RESTORES" || exit 1
        done || exit 1
    fi
fi

# apps pm uninstalled before this boot that were restored before it
PM_UNINSTALLED="$PERSIST_DIR/pm_uninstalled.txt"
if [ -f "$PM_UNINSTALLED" ]; then
    pending_restores="$PM_UNINSTALLED.new.$$"
    : > "$pending_restores" || exit 1
    journal_restores=$({
        [ -f "$APPLIED" ] && cat "$APPLIED"
        printf '\n##SAN_SPLIT##\n'
        cat "$PM_UNINSTALLED"
    } | awk '
        $0 == "##SAN_SPLIT##" { second = 1; next }
        !second { if ($0 !~ /^$|^#/) applied[$1] = 1; next }
        NF && !($1 in applied) { print $1 }
    ') || { rm -f "$pending_restores"; exit 1; }
    for pkg in $journal_restores; do
        pm install-existing "$pkg" </dev/null >/dev/null 2>&1 ||
            echo "$pkg" >> "$pending_restores" || exit 1
    done
    mv -f "$pending_restores" "$PM_UNINSTALLED" || exit 1
fi

# pathless apps need uninstalling, except in whiteout-only mode
FAILED_UNINSTALLS="$PERSIST_DIR/uninstall_failed.tmp"
rm -f "$FAILED_UNINSTALLS"
if [ "$nuke_mode" = whiteout_only ]; then
    to_uninstall=""
    visible=$(pm list packages </dev/null) || exit 1
    {
        printf '%s\n##SAN_APPLIED##\n' "$visible"
        cat "$APPLIED"
    } | awk '
        $0 == "##SAN_APPLIED##" { in_applied = 1; next }
        !in_applied { sub(/^package:/, ""); vis[$0] = 1; next }
        !/^$|^#/ && ($1 in vis) { print $1 }
    ' > "$FAILED_UNINSTALLS"
    [ -s "$FAILED_UNINSTALLS" ] || rm -f "$FAILED_UNINSTALLS"
elif [ "$nuke_mode" = uninstall_only ]; then
    to_uninstall=$(grep -Ev "^$|^#" "$APPLIED" | awk '{print $1}')
else
    to_uninstall=$(grep -Ev "^$|^#" "$APPLIED" | awk '$2 !~ /^\/.*\.apk$/ || $2 ~ /^\/data\// {print $1}')
fi
if [ -n "$to_uninstall" ]; then
    for pkg in $to_uninstall; do
        pm uninstall --user 0 "$pkg" </dev/null >/dev/null 2>&1
        # already uninstalled apps fail too, so check the result instead
        pm list packages "$pkg" </dev/null 2>/dev/null | grep -qx "package:$pkg" && echo "$pkg" >> "$FAILED_UNINSTALLS"
    done
fi

# ensure the remove list exists and save nuked apps to old list
# a failed mount left these apps visible, so dont record them as applied
if [ -f "$PERSIST_DIR/mount_failed" ]; then
    update_description "[ERROR] mount failed, apps are not hidden"
    rm -f "$APPLIED" "$FAILED_RESTORES" "$FAILED_UNINSTALLS"
    exit 1
fi
SNAPSHOT="$REMOVE_LIST.old.new.$$"
if [ -f "$FAILED_UNINSTALLS" ]; then
    awk 'NR==FNR { failed[$1]=1; next } !($1 in failed)' "$FAILED_UNINSTALLS" "$APPLIED" > "$SNAPSHOT"
else
    cp -f "$APPLIED" "$SNAPSHOT"
fi || { rm -f "$SNAPSHOT"; exit 1; }
if [ -s "$SNAPSHOT" ] && [ "$(tail -c 1 "$SNAPSHOT" | wc -l)" -eq 0 ]; then
    echo >> "$SNAPSHOT" || { rm -f "$SNAPSHOT"; exit 1; }
fi
[ ! -f "$FAILED_RESTORES" ] || cat "$FAILED_RESTORES" >> "$SNAPSHOT" || { rm -f "$SNAPSHOT"; exit 1; }
mv -f "$SNAPSHOT" "$REMOVE_LIST.old" || { rm -f "$SNAPSHOT"; exit 1; }
rm -f "$FAILED_RESTORES" "$FAILED_UNINSTALLS" "$APPLIED"
[ -s "$PM_UNINSTALLED" ] || rm -f "$PM_UNINSTALLED"
[ -f "$RAW_LIST" ] || touch "$RAW_LIST" || exit 1
RAW_SNAPSHOT="$RAW_LIST.old.new.$$"
cp -f "$RAW_LIST" "$RAW_SNAPSHOT" || { rm -f "$RAW_SNAPSHOT"; exit 1; }
mv -f "$RAW_SNAPSHOT" "$RAW_LIST.old" || { rm -f "$RAW_SNAPSHOT"; exit 1; }

for list in "$REMOVE_LIST" "$RAW_LIST"; do
    cp -f "$list.old" "$list.boot.new" && mv -f "$list.boot.new" "$list.boot" || exit 1
    cp -f "$list.old" "$list.last.new" && mv -f "$list.last.new" "$list.last" || exit 1
done

# EOF
