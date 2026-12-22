// Only the capture process handles CA key material. A single system credential
// holds the original DER certificate followed by its PKCS#8 signing key.
use super::Error;
use hyper::body::Bytes;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use time::{Duration, OffsetDateTime};
use zeroize::Zeroizing;

pub struct Authority {
    pub cert: Bytes,
    pub issuer: Issuer<'static, KeyPair>,
}

fn generate(now: OffsetDateTime) -> Result<Zeroizing<Vec<u8>>, Error> {
    let mut root = CertificateParams::new(vec![])?;
    root.not_before = now - Duration::minutes(10);
    root.not_after = now + Duration::days(365 * 3);
    root.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    root.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    root.distinguished_name
        .push(DnType::CommonName, "Dolina Test Lab CA");
    let key = KeyPair::generate()?;
    let mut data = Zeroizing::new(root.self_signed(&key)?.der().to_vec());
    data.extend_from_slice(key.serialized_der());
    Ok(data)
}

fn restore(data: &[u8], now: OffsetDateTime) -> Result<Option<Authority>, Error> {
    let (private, cert) =
        x509_parser::parse_x509_certificate(data).map_err(|_| "invalid Test Lab CA")?;
    let key = KeyPair::try_from(private)?;
    if !cert.is_ca() || cert.public_key().subject_public_key.data.as_ref() != key.public_key_raw() {
        return Err("invalid Test Lab signing key".into());
    }
    cert.verify_signature(None)?;
    if cert.validity().not_before.to_datetime() > now {
        return Err("check system clock".into());
    }
    // Renew before the next full 24-hour leaf would outlive its issuer.
    if cert.validity().not_after.to_datetime() <= now + Duration::days(1) {
        return Ok(None);
    }
    let public = &data[..data.len() - private.len()];
    Ok(Some(Authority {
        cert: Bytes::copy_from_slice(public),
        issuer: Issuer::from_ca_cert_der(&public.into(), key)?,
    }))
}

fn stored(entry: &keyring_core::Entry, now: OffsetDateTime) -> Result<Authority, Error> {
    match entry.get_secret() {
        Ok(data) => {
            if let Some(ca) = restore(&Zeroizing::new(data), now)? {
                return Ok(ca);
            }
        }
        Err(keyring_core::Error::NoEntry) => {}
        Err(e) => return Err(e.into()),
    }
    entry.set_secret(&generate(now)?)?;
    let saved = Zeroizing::new(entry.get_secret()?);
    restore(&saved, now)?.ok_or_else(|| "expired Test Lab CA".into())
}

#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
fn system_entry() -> Result<keyring_core::Entry, Error> {
    #[cfg(target_os = "macos")]
    use apple_native_keyring_store::keychain::Store;
    #[cfg(target_os = "linux")]
    use dbus_secret_service_keyring_store::Store;
    use keyring_core::api::CredentialStoreApi;
    #[cfg(target_os = "windows")]
    use windows_native_keyring_store::Store;
    // Keep Windows generic credentials local to the current user on this PC.
    #[cfg(target_os = "windows")]
    let options = Some(std::collections::HashMap::from([("persistence", "local")]));
    #[cfg(not(target_os = "windows"))]
    let options = None;
    Ok(Store::new()?.build("Dolina Test Lab CA", "testlab.mobile", options.as_ref())?)
}

pub fn load(isolated: bool) -> Result<Authority, Error> {
    let now = OffsetDateTime::now_utc();
    if isolated {
        // Loopback and isolated acceptance tests never touch the user's store.
        return restore(&generate(now)?, now)?.ok_or_else(|| "invalid Test Lab CA".into());
    }
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    return stored(&system_entry()?, now);
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    Err("unsupported system credential store".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use keyring_core::api::CredentialStoreApi;

    #[test]
    fn restart_keeps_der_and_key_until_renewal() {
        let store = keyring_core::mock::Store::new().unwrap();
        let open = || store.build("fixture", "test", None).unwrap();
        let now = OffsetDateTime::now_utc();
        let first = stored(&open(), now).unwrap();
        let second = stored(&open(), now + Duration::days(300)).unwrap();
        assert_eq!(first.cert, second.cert);
        assert_eq!(
            first.issuer.key().public_key_raw(),
            second.issuer.key().public_key_raw()
        );
        let renewed = stored(&open(), now + Duration::days(1094)).unwrap();
        assert_ne!(first.cert, renewed.cert);
        assert_eq!(
            renewed.cert,
            stored(&open(), now + Duration::days(1095)).unwrap().cert
        );
    }

    #[test]
    fn broken_or_mismatched_credential_is_never_overwritten() {
        let store = keyring_core::mock::Store::new().unwrap();
        let entry = store.build("fixture", "test", None).unwrap();
        let now = OffsetDateTime::now_utc();
        let mut mismatch = stored(&entry, now).unwrap().cert.to_vec();
        mismatch.extend_from_slice(KeyPair::generate().unwrap().serialized_der());
        for data in [mismatch, vec![1, 2, 3]] {
            entry.set_secret(&data).unwrap();
            assert!(stored(&entry, now).is_err());
            assert!(entry.get_secret().unwrap() == data);
        }
    }
}
