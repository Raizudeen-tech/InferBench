use super::*;
use std::process::{Command, Stdio};

#[cfg(target_os = "macos")]
pub(super) const INSTALL_ERROR: &str = "Gateway change cancelled or denied. Allow administrator access and check the InferBench launch daemon in Console.";
#[cfg(not(target_os = "macos"))]
pub(super) const INSTALL_ERROR: &str = "Gateway change cancelled or unavailable. Check administrator approval, systemd, pkexec and the inferbench-gateway service log.";

pub(in crate::gateway) fn directory() -> Result<PathBuf> {
    Ok(if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/InferBenchGateway")
    } else {
        PathBuf::from("/var/lib/inferbench-gateway")
    })
}

fn uid() -> Result<String> {
    let id = Command::new("/usr/bin/id").arg("-u").output()?;
    let uid = String::from_utf8(id.stdout)?.trim().parse::<u32>()?;
    Ok(uid.to_string())
}

#[cfg(target_os = "linux")]
pub(super) fn peer_owner(peer: u16, server: u16) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    let owner = fs::metadata("/proc/self")?.uid().to_string();
    let src = format!("0100007F:{peer:04X}");
    let dst = format!("0100007F:{server:04X}");
    let connections = fs::read_to_string("/proc/net/tcp")?;
    ensure!(
        connections.lines().any(|line| {
            let fields: Vec<_> = line.split_whitespace().take(8).collect();
            fields.len() == 8
                && fields[1] == src
                && fields[2] == dst
                && fields[3] == "01"
                && fields[7] == owner
        }),
        "Local account required"
    );
    Ok(owner)
}

#[cfg(target_os = "macos")]
pub(super) fn peer_owner(peer: u16, server: u16) -> Result<String> {
    let owner = uid()?;
    let sockets = Command::new("/usr/sbin/lsof")
        .args([
            "-nP",
            "-a",
            "-u",
            &owner,
            "-i4TCP",
            "-sTCP:ESTABLISHED",
            "-Fn",
        ])
        .output()?;
    let target = format!("n127.0.0.1:{peer}->127.0.0.1:{server}");
    ensure!(
        String::from_utf8_lossy(&sockets.stdout)
            .lines()
            .any(|l| l == target),
        "Local account required"
    );
    Ok(owner)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn peer_owner(_: u16, _: u16) -> Result<String> {
    anyhow::bail!("Unsupported service platform")
}

pub(super) fn configure(action: Action) -> Result<()> {
    let setup = include_str!("boot.sh");
    let owner = uid()?;
    ensure!(owner != "0", "Run Studio as a regular desktop user");
    let exe = std::env::current_exe()?;
    let binary = exe.to_str().context("Invalid installation path")?;
    let hash = format!("{:x}", Sha256::digest(fs::read(&exe)?));
    let args = [
        "-c",
        setup,
        "inferbench",
        action.name(),
        &owner,
        binary,
        &hash,
    ];
    #[cfg(target_os = "macos")]
    let mut command = {
        // Pass data as argv. AppleScript's quoted form handles spaces and apostrophes.
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.args([
            "-e",
            r#"on run argv
            set scriptLine to "/bin/sh"
            repeat with argument in argv
                set scriptLine to scriptLine & " " & quoted form of (contents of argument)
            end repeat
            do shell script scriptLine with administrator privileges
        end run"#,
            "--",
        ])
        .args(args);
        cmd
    };
    #[cfg(not(target_os = "macos"))]
    let mut command = {
        let mut cmd = Command::new("/usr/bin/pkexec");
        cmd.args(["--disable-internal-agent", "/bin/sh"]).args(args);
        cmd
    };
    ensure!(
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status()?
            .success(),
        "Service action failed"
    );
    Ok(())
}
