#!/bin/sh
# Embedded in Studio. The OS authorization dialog runs this fixed script once
# per lifecycle change. No configuration, paths or commands come from HTTP.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
umask 022
action=$1 owner=$2 source=$3 expected=$4
case "$owner" in 0|''|*[!0-9]*) exit 1 ;; esac
case "$action" in enable|start|stop|restart|disable) ;; *) exit 1 ;; esac
platform=$(uname -s)
case "$platform" in
  Linux)
    root=/var/lib/inferbench-gateway
    job=inferbench-gateway.service
    unit=/etc/systemd/system/$job
    command -v systemctl >/dev/null
    ;;
  Darwin)
    root='/Library/Application Support/InferBenchGateway'
    job=org.inferbench.gateway
    unit=/Library/LaunchDaemons/$job.plist
    ;;
  *) exit 1 ;;
esac

if [ ! -d "$root" ]; then
    [ "$action" = enable ] && mkdir -m 755 "$root" || exit 1
fi
[ ! -L "$root" ]
if [ -f "$root/owner" ]; then
    [ "$(cat "$root/owner")" = "$owner" ]
else
    [ "$action" = enable ]
    printf '%s\n' "$owner" > "$root/owner"
fi

if [ "$action" = enable ]; then
    [ ! -e "$unit" ] && [ ! -L "$unit" ] || exit 1
    if [ ! -d "$root/state" ]; then
        mkdir -m 700 "$root/state"
        chown "$owner" "$root/state"
    fi
    # Stage the copy privately and verify it before making it executable.
    tmp=$(mktemp "$root/installer.XXXXXXXX")
    trap 'rm -f "$tmp"' EXIT
    cat "$source" > "$tmp"
    if [ "$platform" = Linux ]; then
        actual=$(sha256sum "$tmp" | cut -d ' ' -f 1)
    else
        actual=$(shasum -a 256 "$tmp" | cut -d ' ' -f 1)
    fi
    [ "$actual" = "$expected" ]
    chmod 755 "$tmp"
    mv -f "$tmp" "$root/inferbench"
    trap - EXIT
    if [ "$platform" = Linux ]; then
        cat > "$unit" <<EOF
[Unit]
Description=InferBench local inference gateway
After=network.target

[Service]
Type=simple
User=$owner
WorkingDirectory=$root/state
ExecStart=$root/inferbench gateway managed
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$root/state

[Install]
WantedBy=multi-user.target
EOF
        systemctl daemon-reload
        if ! systemctl enable "$job"; then
            rm -f "$unit"
            systemctl daemon-reload
            exit 1
        fi
    else
        username=$(id -nu "$owner")
        case "$username" in ''|*[!a-zA-Z0-9_.-]*) exit 1 ;; esac
        cat > "$unit" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>$job</string>
<key>ProgramArguments</key><array><string>$root/inferbench</string><string>gateway</string><string>managed</string></array>
<key>UserName</key><string>$username</string>
<key>WorkingDirectory</key><string>$root/state</string>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ThrottleInterval</key><integer>10</integer>
</dict></plist>
EOF
    fi
    touch "$root/enabled"
    action=start
fi

if [ "$platform" = Linux ]; then
    if [ "$action" = disable ]; then
        systemctl disable --now "$job"
        rm -f "$unit"
        systemctl daemon-reload
    else
        systemctl "$action" "$job"
    fi
else
    if [ "$action" != start ] && launchctl print "system/$job" >/dev/null 2>&1; then
        launchctl bootout "system/$job"
    fi
    case "$action" in
        disable) rm -f "$unit" ;;
        start|restart)
            if launchctl print "system/$job" >/dev/null 2>&1; then
                launchctl kickstart "system/$job"
            else
                launchctl bootstrap system "$unit"
            fi
            ;;
    esac
fi
if [ "$action" = disable ]; then
    rm -f "$root/enabled" "$root/inferbench"
fi
