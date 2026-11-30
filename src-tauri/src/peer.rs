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

/// Without a way to attribute loopback sockets, refuse nothing (non-unix builds
/// are not a supported target yet).
#[cfg(not(unix))]
pub fn is_own_connection(_peer: SocketAddr, _listener: SocketAddr) -> bool {
    true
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

#[cfg(all(test, unix))]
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
        let mut child = std::process::Command::new("nc")
            .args(["127.0.0.1", &addr.port().to_string()])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .spawn()
            .expect("nc is available on macOS");
        let (_server, peer) =
            tokio::time::timeout(std::time::Duration::from_secs(5), listener.accept())
                .await
                .unwrap()
                .unwrap();
        assert!(!is_own_connection(peer, addr));
        let _ = child.kill();
        let _ = child.wait();
    }
}
