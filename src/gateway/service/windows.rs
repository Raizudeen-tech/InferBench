use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, LocalFree, WAIT_OBJECT_0},
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_ALL,
    },
    Security::{
        Authorization::ConvertSidToStringSidW, GetTokenInformation, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    },
    System::Threading::{
        GetExitCodeProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
        WaitForSingleObject,
    },
    UI::Shell::{SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW},
};

pub(super) const INSTALL_ERROR: &str = "Gateway change cancelled or unavailable. Check administrator approval and Windows Task Scheduler.";

pub(in crate::gateway) fn directory() -> Result<PathBuf> {
    let programs = std::env::var_os("ProgramFiles").context("Cannot locate Program Files")?;
    Ok(PathBuf::from(programs).join("InferBenchGateway"))
}

fn user_sid(pid: u32) -> Result<String> {
    // SAFETY: both returned handles are owned, and the aligned token buffer
    // lives through SID conversion. Windows allocates the string with LocalAlloc.
    unsafe {
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        ensure!(!raw.is_null(), "Cannot verify process");
        let process = OwnedHandle::from_raw_handle(raw);
        let mut token = ptr::null_mut();
        ensure!(
            OpenProcessToken(process.as_raw_handle(), TOKEN_QUERY, &mut token) != 0,
            "Cannot query process token"
        );
        let token = OwnedHandle::from_raw_handle(token);
        let mut buffer = [0usize; 128];
        let mut len = 0;
        ensure!(
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                buffer.as_mut_ptr().cast(),
                size_of_val(&buffer) as u32,
                &mut len
            ) != 0,
            "Cannot identify process user"
        );
        let sid = (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let mut text = ptr::null_mut();
        ensure!(
            ConvertSidToStringSidW(sid, &mut text) != 0,
            "Cannot read account SID"
        );
        let mut n = 0;
        while *text.add(n) != 0 {
            n += 1;
        }
        let result = String::from_utf16(std::slice::from_raw_parts(text, n));
        LocalFree(text.cast());
        Ok(result?)
    }
}

pub(super) fn peer_owner(peer: u16, server: u16) -> Result<String> {
    let mut size = 0u32;
    let localhost = u32::from_ne_bytes([127, 0, 0, 1]);
    for _ in 0..3 {
        let mut table = vec![0u32; (size as usize).div_ceil(4)];
        let dst = if table.is_empty() {
            ptr::null_mut()
        } else {
            table.as_mut_ptr().cast()
        };
        // SAFETY: the API takes a byte count and returns an aligned DWORD count
        // followed by that many IPv4 rows. Validate the bounds before slicing.
        let code = unsafe { GetExtendedTcpTable(dst, &mut size, 0, 2, TCP_TABLE_OWNER_PID_ALL, 0) };
        if code == ERROR_INSUFFICIENT_BUFFER {
            continue;
        }
        ensure!(
            code == 0 && !table.is_empty(),
            "Cannot identify browser connection"
        );
        let count = table[0] as usize;
        ensure!(
            count <= (table.len() - 1) * 4 / size_of::<MIB_TCPROW_OWNER_PID>(),
            "Invalid TCP table"
        );
        let rows = unsafe {
            std::slice::from_raw_parts(table[1..].as_ptr().cast::<MIB_TCPROW_OWNER_PID>(), count)
        };
        let row = rows
            .iter()
            .find(|r| {
                r.dwState == 5
                    && r.dwLocalAddr == localhost
                    && r.dwRemoteAddr == localhost
                    && u16::from_be(r.dwLocalPort as u16) == peer
                    && u16::from_be(r.dwRemotePort as u16) == server
            })
            .context("No matching local connection")?;
        let owner = user_sid(std::process::id())?;
        ensure!(
            user_sid(row.dwOwningPid)? == owner,
            "Local account required"
        );
        return Ok(owner);
    }
    anyhow::bail!("TCP table changed")
}

pub(super) fn configure(action: Action) -> Result<()> {
    let exe = std::env::current_exe()?;
    let path = STANDARD.encode(exe.to_str().context("Invalid binary path")?.as_bytes());
    let hash = format!("{:x}", Sha256::digest(fs::read(&exe)?));
    let owner = user_sid(std::process::id())?;
    // Only an enum, numeric SID, hex digest and base64 path enter the fixed
    // script. No parameters supplied by a browser are interpreted as commands.
    let script = format!(
        "$action='{}'\n$owner='{}'\n$hash='{}'\n$binary='{}'\n{}",
        action.name(),
        owner,
        hash,
        path,
        include_str!("boot.ps1")
    );
    ensure!(!script.contains('"'), "Unexpected script delimiter");
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    let parameters = wide(&format!(
        "-NoProfile -NonInteractive -WindowStyle Hidden -Command \"{script}\""
    ));
    let verb = wide("runas");
    let ps = wide(&format!(
        r"{}\System32\WindowsPowerShell\v1.0\powershell.exe",
        std::env::var("SystemRoot")?
    ));
    let mut request = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: verb.as_ptr(),
        lpFile: ps.as_ptr(),
        lpParameters: parameters.as_ptr(),
        nShow: 0, // SW_HIDE. Windows still owns and displays the UAC prompt.
        ..Default::default()
    };
    // SAFETY: all terminated strings outlive the synchronous call. NOCLOSEPROCESS
    // transfers the returned process handle to us. Wait off the async runtime.
    unsafe {
        ensure!(
            ShellExecuteExW(&mut request) != 0 && !request.hProcess.is_null(),
            "Administrator approval required"
        );
        let process = OwnedHandle::from_raw_handle(request.hProcess);
        let mut code = 1;
        ensure!(
            WaitForSingleObject(process.as_raw_handle(), 120_000) == WAIT_OBJECT_0
                && GetExitCodeProcess(process.as_raw_handle(), &mut code) != 0
                && code == 0,
            "Service action failed"
        );
    }
    Ok(())
}
