//! Loopback peer ownership check for local port forwards.
//!
//! A forward listens on `127.0.0.1:<ephemeral>`, which any local process (or any
//! other user on the machine) could dial to ride the SSH tunnel. Before relaying an
//! accepted connection we confirm the other end is a socket owned by this process:
//! one of our open file descriptors must have the accepted peer as its local address
//! and the listener as its remote address.

use std::net::{SocketAddr, SocketAddrV4};

/// True when `peer` (as returned by `accept`) is one of this process's own sockets
/// connected to `listener`.
#[cfg(unix)]
pub fn is_own_connection(peer: SocketAddr, listener: SocketAddr) -> bool {
    let (SocketAddr::V4(peer), SocketAddr::V4(listener)) = (peer, listener) else {
        return false;
    };
    // `/dev/fd` lists this process's open descriptors on macOS and Linux.
    let Ok(entries) = std::fs::read_dir("/dev/fd") else {
        return false;
    };
    entries
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse::<libc::c_int>().ok())
        .any(|fd| {
            sock_addr(fd, libc::getsockname) == Some(peer)
                && sock_addr(fd, libc::getpeername) == Some(listener)
        })
}

/// Windows has no `/dev/fd`: the TCP table names the owning process of each
/// connection. The accepted peer's row (local = peer, remote = listener) must
/// belong to this process.
#[cfg(windows)]
pub fn is_own_connection(peer: SocketAddr, listener: SocketAddr) -> bool {
    let (SocketAddr::V4(peer), SocketAddr::V4(listener)) = (peer, listener) else {
        return false;
    };
    tcp_owner(peer, listener) == Some(std::process::id())
}

/// The pid owning the IPv4 TCP connection `local` -> `remote`, if listed.
#[cfg(windows)]
fn tcp_owner(local: SocketAddrV4, remote: SocketAddrV4) -> Option<u32> {
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID,
        TCP_TABLE_OWNER_PID_CONNECTIONS,
    };
    use windows::Win32::Networking::WinSock::AF_INET;

    const NO_ERROR: u32 = 0;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    let addr = |a: u32, p: u32| SocketAddrV4::new(u32::from_be(a).into(), u16::from_be(p as u16));
    // The table can grow between the size query and the read: retry a few times.
    let mut size = 0u32;
    for _ in 0..4 {
        // u32 elements keep the buffer aligned for the table header and rows.
        let mut buf = vec![0u32; (size as usize).div_ceil(4).max(1)];
        // SAFETY: `buf` holds at least `size` writable bytes; the call writes at
        // most that many and updates `size` when it needs more.
        let rc = unsafe {
            GetExtendedTcpTable(
                Some(buf.as_mut_ptr().cast()),
                &mut size,
                false,
                AF_INET.0 as u32,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        match rc {
            NO_ERROR => {
                // SAFETY: on success the buffer starts with a MIB_TCPTABLE_OWNER_PID
                // followed by `dwNumEntries` rows, all within `size` bytes.
                let rows = unsafe {
                    let table = &*buf.as_ptr().cast::<MIB_TCPTABLE_OWNER_PID>();
                    std::slice::from_raw_parts(
                        table.table.as_ptr().cast::<MIB_TCPROW_OWNER_PID>(),
                        table.dwNumEntries as usize,
                    )
                };
                return rows
                    .iter()
                    .find(|r| {
                        addr(r.dwLocalAddr, r.dwLocalPort) == local
                            && addr(r.dwRemoteAddr, r.dwRemotePort) == remote
                    })
                    .map(|r| r.dwOwningPid);
            }
            ERROR_INSUFFICIENT_BUFFER => continue,
            _ => return None,
        }
    }
    None
}

/// No way to attribute loopback sockets: refuse every connection.
#[cfg(not(any(unix, windows)))]
pub fn is_own_connection(_peer: SocketAddr, _listener: SocketAddr) -> bool {
    false
}

#[cfg(unix)]
type AddrFn =
    unsafe extern "C" fn(libc::c_int, *mut libc::sockaddr, *mut libc::socklen_t) -> libc::c_int;

/// The IPv4 address `f` (getsockname / getpeername) reports for `fd`, if any.
#[cfg(unix)]
fn sock_addr(fd: libc::c_int, f: AddrFn) -> Option<SocketAddrV4> {
    let mut sa: libc::sockaddr_in = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t;
    // SAFETY: `sa` is a valid, writable sockaddr_in and `len` holds its size. A
    // non-socket or closed fd makes the call fail (ENOTSOCK / EBADF); nothing is
    // dereferenced on failure.
    let rc = unsafe { f(fd, (&mut sa as *mut libc::sockaddr_in).cast(), &mut len) };
    if rc != 0 || i32::from(sa.sin_family) != libc::AF_INET {
        return None;
    }
    Some(SocketAddrV4::new(
        u32::from_be(sa.sin_addr.s_addr).into(),
        u16::from_be(sa.sin_port),
    ))
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn own_connection_is_recognised() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let _client = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (_server, peer) = listener.accept().await.unwrap();
        assert!(is_own_connection(peer, addr));
    }

    #[tokio::test]
    async fn foreign_peer_is_rejected() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        // A peer address no socket of ours holds.
        let fake: SocketAddr = "127.0.0.1:1".parse().unwrap();
        assert!(!is_own_connection(fake, addr));
    }

    /// The real attack: a different process dials the forward port.
    #[tokio::test]
    async fn other_process_is_rejected() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        #[cfg(unix)]
        let mut child = std::process::Command::new("nc")
            .args(["127.0.0.1", &addr.port().to_string()])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("nc is available on macOS and the Linux CI image");
        #[cfg(windows)]
        let mut child = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                &format!(
                    "$c = New-Object Net.Sockets.TcpClient('127.0.0.1', {}); Start-Sleep 60",
                    addr.port()
                ),
            ])
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("powershell is available on Windows");
        let (_server, peer) =
            // PowerShell can take well over 5 s to start on a cold CI runner.
            tokio::time::timeout(std::time::Duration::from_secs(60), listener.accept())
                .await
                .unwrap()
                .unwrap();
        assert!(!is_own_connection(peer, addr));
        let _ = child.kill();
        let _ = child.wait();
    }
}
