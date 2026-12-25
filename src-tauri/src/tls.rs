//! rustls client configs.
//!
//! `verify-full` checks the chain against Mozilla + macOS system roots and the
//! hostname. `require` encrypts but does not verify the certificate, matching
//! libpq's `sslmode=require`. A profile's CA certificate file replaces the roots
//! of `verify-full`, like libpq's `sslrootcert`: once a private CA is named, no
//! public CA can vouch for that server.

use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::{Arc, OnceLock};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};

use crate::error::{AppError, AppResult};
use crate::tunnel::expand_home;

/// Largest CA file read. AWS's bundle for every region is about 165 KB.
const MAX_CA_FILE: u64 = 1 << 20;

fn provider() -> Arc<CryptoProvider> {
    static P: OnceLock<Arc<CryptoProvider>> = OnceLock::new();
    P.get_or_init(|| Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .clone()
}

pub fn install_default_provider() {
    let _ = CryptoProvider::install_default((*provider()).clone());
}

fn roots() -> RootCertStore {
    let mut store = RootCertStore::empty();
    store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    for cert in rustls_native_certs::load_native_certs().certs {
        let _ = store.add(cert);
    }
    store
}

/// The certificates in a PEM file, each checked to be usable as a trust anchor.
pub fn read_ca_file(path: &Path) -> AppResult<Vec<CertificateDer<'static>>> {
    let fail =
        |why: &str| AppError::Connection(format!("CA certificate file {}: {why}", path.display()));
    let full = expand_home(path);
    // Checked before opening: opening a pipe would block.
    let meta = std::fs::metadata(&full).map_err(|e| fail(&e.to_string()))?;
    if !meta.is_file() {
        return Err(fail("not a regular file"));
    }
    let mut pem = Vec::new();
    File::open(&full)
        .and_then(|f| f.take(MAX_CA_FILE + 1).read_to_end(&mut pem))
        .map_err(|e| fail(&e.to_string()))?;
    if pem.len() as u64 > MAX_CA_FILE {
        return Err(fail("larger than 1 MB"));
    }
    let certs: Vec<_> = CertificateDer::pem_slice_iter(&pem)
        .collect::<Result<_, _>>()
        .map_err(|_| fail("not a valid PEM file"))?;
    if certs.is_empty() {
        return Err(fail("no certificate found; it must be in PEM format"));
    }
    let mut store = RootCertStore::empty();
    for cert in &certs {
        store
            .add(cert.clone())
            .map_err(|_| fail("it holds a certificate that can't be read"))?;
    }
    Ok(certs)
}

pub fn verified() -> ClientConfig {
    verified_by(roots())
}

/// Like `verified`, but trusts only the certificates in `ca_file`.
pub fn verified_with_ca(ca_file: &Path) -> AppResult<ClientConfig> {
    let mut store = RootCertStore::empty();
    store.add_parsable_certificates(read_ca_file(ca_file)?);
    Ok(verified_by(store))
}

fn verified_by(roots: RootCertStore) -> ClientConfig {
    ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .expect("tls versions")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

pub fn unverified() -> ClientConfig {
    ClientConfig::builder_with_provider(provider())
        .with_safe_default_protocol_versions()
        .expect("tls versions")
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(NoCertVerification(provider())))
        .with_no_client_auth()
}

#[derive(Debug)]
struct NoCertVerification(Arc<CryptoProvider>);

impl ServerCertVerifier for NoCertVerification {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    // Handshake signatures are still verified, so the session key is bound to the presented cert.
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(name: &str, content: &[u8]) -> AppResult<Vec<CertificateDer<'static>>> {
        let path =
            std::env::temp_dir().join(format!("vaaradhi-ca-{}-{name}", uuid::Uuid::new_v4()));
        std::fs::write(&path, content).unwrap();
        let out = read_ca_file(&path);
        std::fs::remove_file(path).unwrap();
        out
    }

    #[test]
    fn reads_every_certificate_of_a_bundle() {
        let pem = |n: &str| {
            rcgen::generate_simple_self_signed(vec![n.to_owned()])
                .unwrap()
                .cert
                .pem()
        };
        let bundle = format!("# region one\n{}\n{}", pem("a"), pem("b"));
        assert_eq!(read("bundle", bundle.as_bytes()).unwrap().len(), 2);
    }

    #[test]
    fn refuses_files_that_hold_no_usable_certificate() {
        let bad = b"-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
        for (content, want) in [
            (&b""[..], "no certificate found"),
            (b"not a certificate", "no certificate found"),
            (bad, "can't be read"),
            (&vec![b'x'; MAX_CA_FILE as usize + 1], "larger than 1 MB"),
        ] {
            let err = read("bad", content).unwrap_err().to_string();
            assert!(err.contains(want), "{err}");
        }
        assert!(read_ca_file(Path::new("/nonexistent/ca.pem")).is_err());
        let err = read_ca_file(&std::env::temp_dir()).unwrap_err().to_string();
        assert!(err.contains("not a regular file"), "{err}");
    }
}
