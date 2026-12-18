//! Desktop adapter for the approved password-based task source.
mod client;
mod domain;
mod writeback;

use dolina_plugin_sdk::tasks::{Error, Registration, Session, Transport};
use serde_json::Value;

trait Client {
    fn account(&self) -> &str;
    fn allow_write(&self) -> bool;
    fn write_id(&self) -> &str;
    fn base_path(&self) -> &str;
    fn get(&mut self, path: &str) -> Result<Value, Error>;
    fn submit(&mut self, path: &str, form: &[(String, String)]) -> Result<Value, Error>;
    fn image(&mut self, path: &str) -> Result<(String, Vec<u8>), Error>;
}

impl Session for client::Session {
    fn remaining(&self) -> Option<std::time::Duration> {
        client::Session::remaining(self)
    }

    fn dispatch(
        &mut self,
        http: &mut dyn Transport,
        method: &str,
        task: &Value,
    ) -> Result<Value, Error> {
        client::Session::dispatch(self, http, method, task)
    }
}

pub const ADAPTER: Registration = Registration {
    plugin: "example.zentao",
    source: "zentao",
    // Static hosts pin the data-only manifest. Signed modules bind the verified
    // package digest at load time. The older digests cover legacy installations.
    fingerprints: &[
        "8bb935899d2b22a7853666385b77cb23e1646a40de9f5ffd80f3aacd535bab2e",
        "5dc3e5332201250abea9b913bef1e26b098f0b22b6872816a6323b2d004e8864",
        "d1c0fd26b8e83b4f648b0f0ca374e6d76a75800bb333e7b4a76b9aeadfae5111",
    ],
    revision: "web-password-v1",
    site_path: client::site_path,
    login_paths: &["user-login.html", "zentao/user-login.html"],
    create: || Box::new(client::Session::default()),
};
