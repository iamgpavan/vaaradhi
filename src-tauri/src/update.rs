//! Update check: the newest release in the public downloads repo, compared
//! with this build. Runs only when the user turned it on (asked once in the app)
//! or ran `vaaradhi update`. Sends nothing about the user: a plain GET with
//! `User-Agent: Vaaradhi`, verified TLS, a timeout and a size cap.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::error::{AppError, AppResult};

pub const CURRENT: &str = env!("CARGO_PKG_VERSION");
const REPO: &str = "iamgpavan/vaaradhi-releases";
const HOST: &str = "api.github.com";
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BYTES: usize = 512 << 10;
/// Release pages the app may open.
const RELEASES_URL: &str = "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/";
#[cfg(target_os = "macos")]
pub const UPGRADE_COMMAND: &str = "brew upgrade --cask vaaradhi";
#[cfg(windows)]
pub const UPGRADE_COMMAND: &str = "winget upgrade Vaaradhi.Vaaradhi";
#[cfg(not(any(target_os = "macos", windows)))]
pub const UPGRADE_COMMAND: &str = "brew upgrade vaaradhi";

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Available {
    pub version: String,
    pub url: String,
    pub upgrade_command: &'static str,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub current: &'static str,
    pub available: Option<Available>,
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

/// `major.minor.patch[-pre]`, compared by SemVer rules (a pre-release sorts
/// before its release; numeric identifiers compare as numbers).
#[derive(Debug, PartialEq, Eq)]
pub struct Version {
    core: [u64; 3],
    pre: Vec<String>,
}

impl Version {
    pub fn parse(s: &str) -> Option<Self> {
        let s = s.strip_prefix('v').unwrap_or(s);
        let s = s.split('+').next()?;
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, p.split('.').map(str::to_owned).collect()),
            None => (s, Vec::new()),
        };
        let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
        let core = [parts.next()??, parts.next()??, parts.next()??];
        if parts.next().is_some() {
            return None;
        }
        Some(Self { core, pre })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(o))
    }
}

impl Ord for Version {
    fn cmp(&self, o: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering::*;
        self.core
            .cmp(&o.core)
            .then_with(|| match (self.pre.is_empty(), o.pre.is_empty()) {
                (true, true) => Equal,
                (true, false) => Greater,
                (false, true) => Less,
                (false, false) => {
                    for (a, b) in self.pre.iter().zip(&o.pre) {
                        let c = match (a.parse::<u64>(), b.parse::<u64>()) {
                            (Ok(x), Ok(y)) => x.cmp(&y),
                            (Ok(_), Err(_)) => Less,
                            (Err(_), Ok(_)) => Greater,
                            _ => a.cmp(b),
                        };
                        if c != Equal {
                            return c;
                        }
                    }
                    self.pre.len().cmp(&o.pre.len())
                }
            })
    }
}

/// Whether `url` is a release page in the downloads repo (and nothing else).
pub fn is_release_url(url: &str) -> bool {
    url.strip_prefix(RELEASES_URL).is_some_and(|tag| {
        !tag.is_empty()
            && tag.len() <= 64
            && tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-+_".contains(c))
    })
}

/// The newest release above `current`. Pre-releases count only while this
/// build is a pre-release itself.
fn newest(current: &str, body: &[u8]) -> AppResult<Option<Available>> {
    let releases: Vec<Release> = serde_json::from_slice(body)
        .map_err(|_| AppError::Connection("unexpected reply from GitHub".into()))?;
    let cur = Version::parse(current).ok_or(AppError::Invalid("bad build version"))?;
    let allow_pre = !cur.pre.is_empty();
    Ok(releases
        .into_iter()
        .filter(|r| !r.draft && (allow_pre || !r.prerelease) && is_release_url(&r.html_url))
        .filter_map(|r| Version::parse(&r.tag_name).map(|v| (v, r)))
        .filter(|(v, _)| *v > cur)
        .max_by(|a, b| a.0.cmp(&b.0))
        .map(|(_, r)| Available {
            version: r.tag_name.trim_start_matches('v').to_owned(),
            url: r.html_url,
            upgrade_command: UPGRADE_COMMAND,
        }))
}

/// Split an HTTP/1.1 response into status and (de-chunked) body.
fn parse_response(raw: &[u8]) -> AppResult<(u16, Vec<u8>)> {
    let bad = || AppError::Connection("unexpected reply from GitHub".into());
    let end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(bad)?;
    let head = std::str::from_utf8(&raw[..end]).map_err(|_| bad())?;
    let mut lines = head.split("\r\n");
    let status: u16 = lines
        .next()
        .and_then(|l| l.split(' ').nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or_else(bad)?;
    let chunked = lines.any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    let mut body = &raw[end + 4..];
    if !chunked {
        return Ok((status, body.to_vec()));
    }
    let mut out = Vec::new();
    loop {
        let nl = body.windows(2).position(|w| w == b"\r\n").ok_or_else(bad)?;
        let size_hex = std::str::from_utf8(&body[..nl]).map_err(|_| bad())?;
        let size = usize::from_str_radix(size_hex.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| bad())?;
        body = &body[nl + 2..];
        if size == 0 {
            return Ok((status, out));
        }
        if body.len() < size + 2 {
            return Err(bad());
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
}

async fn fetch() -> AppResult<Vec<u8>> {
    let go = async {
        let tcp = tokio::net::TcpStream::connect((HOST, 443)).await?;
        let connector =
            tokio_rustls::TlsConnector::from(std::sync::Arc::new(crate::tls::verified()));
        let name = rustls::pki_types::ServerName::try_from(HOST).expect("valid host");
        let mut tls = connector.connect(name, tcp).await?;
        let req = format!(
            "GET /repos/{REPO}/releases?per_page=20 HTTP/1.1\r\nHost: {HOST}\r\nUser-Agent: Vaaradhi\r\nAccept: application/vnd.github+json\r\nConnection: close\r\n\r\n"
        );
        tls.write_all(req.as_bytes()).await?;
        let mut raw = Vec::new();
        let mut buf = [0u8; 16 << 10];
        loop {
            let n = match tls.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => n,
                // Some servers close without TLS close_notify after `Connection: close`.
                Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
                Err(e) => return Err(e),
            };
            raw.extend_from_slice(&buf[..n]);
            if raw.len() > MAX_BYTES {
                return Err(std::io::Error::other("reply too large"));
            }
        }
        Ok(raw)
    };
    let raw = tokio::time::timeout(TIMEOUT, go)
        .await
        .map_err(|_| AppError::Connection("GitHub did not answer in time".into()))?
        .map_err(|e| AppError::Connection(format!("could not reach GitHub: {e}")))?;
    match parse_response(&raw)? {
        (200, body) => Ok(body),
        (403 | 429, _) => Err(AppError::Connection(
            "GitHub rate limit reached; try again later".into(),
        )),
        (s, _) => Err(AppError::Connection(format!("GitHub replied {s}"))),
    }
}

pub async fn check() -> AppResult<Check> {
    Ok(Check {
        current: CURRENT,
        available: newest(CURRENT, &fetch().await?)?,
    })
}

/// Terminal commands (`vaaradhi --version`, `vaaradhi update`, `vaaradhi --help`).
/// Returns the exit code, or `None` to start the app.
pub fn cli(args: &[String]) -> Option<i32> {
    // Finder used to pass `-psn_…`; anything like it just starts the app.
    let arg = args.iter().skip(1).find(|a| !a.starts_with("-psn_"))?;
    match arg.as_str() {
        "--version" | "-V" | "version" => {
            println!("vaaradhi {CURRENT}");
            Some(0)
        }
        "update" | "--check-update" => {
            crate::tls::install_default_provider();
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            match rt.block_on(check()) {
                Ok(Check {
                    available: Some(a), ..
                }) => {
                    println!("Vaaradhi {} is available (you have {CURRENT}).", a.version);
                    println!("Update:        {}", a.upgrade_command);
                    println!("Release notes: {}", a.url);
                    Some(0)
                }
                Ok(_) => {
                    println!("Vaaradhi {CURRENT} is the latest version.");
                    Some(0)
                }
                Err(e) => {
                    eprintln!("Could not check for updates: {e}");
                    Some(1)
                }
            }
        }
        "--help" | "-h" | "help" => {
            println!(
                "Vaaradhi {CURRENT}\n\nUsage: vaaradhi [command]\n\n  (none)       open the app\n  --version    print the version\n  update       check GitHub for a newer release\n  --help       show this help"
            );
            Some(0)
        }
        other => {
            eprintln!("vaaradhi: unknown command `{other}` (try --help)");
            Some(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    #[test]
    fn versions_compare_by_semver() {
        assert!(v("0.1.0-beta.10") > v("0.1.0-beta.9"));
        assert!(v("v0.1.0") > v("0.1.0-beta.10"));
        assert!(v("0.2.0-alpha") > v("0.1.9"));
        assert!(v("1.0.0-rc.1") > v("1.0.0-beta.11"));
        assert!(v("1.0.0-beta") < v("1.0.0-beta.1"));
        assert_eq!(v("1.2.3+build.5"), v("1.2.3"));
        for bad in ["1.2", "1.2.3.4", "x.1.2", ""] {
            assert!(Version::parse(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn picks_newest_allowed_release() {
        let body = br#"[
            {"tag_name": "v0.1.0-beta.7", "html_url": "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v0.1.0-beta.7", "prerelease": true},
            {"tag_name": "v0.1.0-beta.9", "html_url": "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v0.1.0-beta.9", "prerelease": true, "draft": true},
            {"tag_name": "v0.1.0-beta.8", "html_url": "https://evil.example/releases/tag/v0.1.0-beta.8", "prerelease": true},
            {"tag_name": "v0.1.0-beta.5", "html_url": "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v0.1.0-beta.5", "prerelease": true},
            {"tag_name": "nonsense", "html_url": "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/nonsense"}
        ]"#;
        let a = newest("0.1.0-beta.6", body).unwrap().unwrap();
        // Drafts and links outside the downloads repo are ignored.
        assert_eq!(a.version, "0.1.0-beta.7");
        assert!(a.url.ends_with("/v0.1.0-beta.7"));
        assert_eq!(newest("0.1.0-beta.7", body).unwrap(), None);
        // A stable build is not offered pre-releases.
        assert_eq!(newest("0.0.9", body).unwrap(), None);
        assert!(newest("0.1.0", b"<html>").is_err());
    }

    #[test]
    fn only_release_pages_may_be_opened() {
        assert!(is_release_url(
            "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v0.1.0-beta.7"
        ));
        for bad in [
            "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/",
            "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v1;rm -rf",
            "https://github.com/iamgpavan/vaaradhi-releases/releases/tag/v1/../../x",
            "https://github.com/other/repo/releases/tag/v1",
            "file:///etc/passwd",
            "http://github.com/iamgpavan/vaaradhi-releases/releases/tag/v1",
        ] {
            assert!(!is_release_url(bad), "{bad}");
        }
    }

    #[test]
    fn parses_plain_and_chunked_responses() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n[]";
        assert_eq!(parse_response(plain).unwrap(), (200, b"[]".to_vec()));
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n[1,\r\n2;x=y\r\n2]\r\n0\r\n\r\n";
        assert_eq!(parse_response(chunked).unwrap(), (200, b"[1,2]".to_vec()));
        assert_eq!(
            parse_response(b"HTTP/1.1 403 Forbidden\r\n\r\n").unwrap().0,
            403
        );
        assert!(
            parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nff\r\nshort")
                .is_err()
        );
        assert!(parse_response(b"garbage").is_err());
    }

    #[test]
    fn cli_commands() {
        let a = |s: &[&str]| cli(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        assert_eq!(a(&["vaaradhi"]), None);
        assert_eq!(a(&["vaaradhi", "-psn_0_12345"]), None);
        assert_eq!(a(&["vaaradhi", "--version"]), Some(0));
        assert_eq!(a(&["vaaradhi", "--help"]), Some(0));
        assert_eq!(a(&["vaaradhi", "--nope"]), Some(2));
    }

    /// Live: reaches GitHub (run with --include-ignored).
    #[tokio::test]
    #[ignore]
    async fn live_check_reaches_github() {
        crate::tls::install_default_provider();
        let c = match check().await {
            // Shared CI runners often exhaust GitHub's unauthenticated rate limit:
            // the request did reach GitHub, which is all this test is for.
            Err(AppError::Connection(m)) if m.contains("rate limit") => return,
            other => other.unwrap(),
        };
        assert_eq!(c.current, CURRENT);
    }
}
