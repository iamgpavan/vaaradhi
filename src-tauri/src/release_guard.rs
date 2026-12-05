//! Release guard: the shipped security settings, pinned. Loosening any of them
//! (Web Inspector in release builds, a weaker CSP, new window permissions, the
//! global Tauri object) fails `cargo test` until this file is changed on
//! purpose, in the same review.

use serde_json::{Value as Json, json};

const CARGO_TOML: &str = include_str!("../Cargo.toml");
const TAURI_CONF: &str = include_str!("../tauri.conf.json");
const CAPABILITY: &str = include_str!("../capabilities/default.json");

fn conf() -> Json {
    serde_json::from_str(TAURI_CONF).expect("tauri.conf.json is valid JSON")
}

/// `[dependencies]` lines (no comments) of Cargo.toml.
fn dependency_lines() -> impl Iterator<Item = &'static str> {
    CARGO_TOML
        .lines()
        .map(|l| l.split('#').next().unwrap_or("").trim())
        .filter(|l| !l.is_empty())
}

#[test]
fn release_builds_have_no_web_inspector() {
    // Tauri enables the inspector in release builds only with its `devtools`
    // feature; debug builds (`tauri dev`) have it regardless.
    let tauri = dependency_lines()
        .find(|l| l.starts_with("tauri ") || l.starts_with("tauri="))
        .expect("tauri dependency");
    assert!(
        !tauri.contains("devtools"),
        "tauri `devtools` feature turns on Web Inspector in release: {tauri}"
    );
    assert!(
        !dependency_lines().any(|l| l.contains("\"devtools\"")),
        "no dependency or feature may enable `devtools`"
    );
}

#[test]
fn csp_stays_strict() {
    let c = conf();
    let csp = &c["app"]["security"]["csp"];
    assert_eq!(
        csp,
        &json!({
            "default-src": "'self'",
            "script-src": "'self'",
            "style-src": "'self'",
            "img-src": "'self' data:",
            "font-src": "'self'",
            "connect-src": "ipc: http://ipc.localhost",
            "object-src": "'none'",
            "base-uri": "'none'",
            "form-action": "'none'",
            "frame-ancestors": "'none'"
        }),
        "release CSP changed"
    );
    // Whatever else changes, never these in the release policy.
    for (directive, value) in csp.as_object().unwrap() {
        for t in value.as_str().unwrap().split_whitespace() {
            let remote =
                (t.contains("://") && t != "http://ipc.localhost") || t == "http:" || t == "https:";
            assert!(
                !(t.contains("unsafe-") || t.contains('*') || t == "blob:" || remote),
                "release CSP must not allow `{t}` in {directive}"
            );
        }
    }
}

#[test]
fn webview_hardening_is_on() {
    let c = conf();
    assert_eq!(
        c["app"]["security"]["freezePrototype"], true,
        "freezePrototype must stay on"
    );
    assert_eq!(
        c["app"]["withGlobalTauri"], false,
        "window.__TAURI__ must not be exposed"
    );
    assert!(
        c["app"]["security"]
            .get("dangerousDisableAssetCspModification")
            .is_none()
    );
    assert!(
        c["app"]["security"]
            .get("dangerousRemoteDomainIpcAccess")
            .is_none()
    );
    assert!(
        c["app"]["security"].get("assetProtocol").is_none(),
        "asset protocol would expose local files"
    );
    assert_eq!(
        c["bundle"]["macOS"]["hardenedRuntime"], true,
        "hardened runtime must stay on"
    );
    // Every window loads the bundled app; none points at a remote URL.
    for w in c["app"]["windows"].as_array().unwrap() {
        assert!(
            w.get("url")
                .is_none_or(|u| !u.as_str().unwrap_or("").contains("://")),
            "remote window url: {w}"
        );
    }
}

#[test]
fn window_permissions_are_pinned() {
    // One capability file; another would grant permissions this test never sees.
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
    let files: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| !n.starts_with('.'))
        .collect();
    assert_eq!(files, ["default.json"], "unexpected capability files");
    let cap: Json = serde_json::from_str(CAPABILITY).expect("capability is valid JSON");
    assert_eq!(cap["windows"], json!(["main"]));
    assert_eq!(
        cap["permissions"],
        json!([
            "core:window:allow-start-dragging",
            "core:window:allow-set-theme"
        ]),
        "new webview permissions need a reason in docs/security/threat-model.md and an update here"
    );
    assert!(
        cap.get("remote").is_none(),
        "no remote origin may get IPC access"
    );
}
