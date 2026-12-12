use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const MAX_PROFILES: usize = 24;
const MAX_BYTES: u64 = 24 * 1024;

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Owner {
    id: String,
    owner: String,
    access: String,
    key: String,
}

impl Owner {
    fn valid(&self) -> bool {
        [&self.id, &self.owner, &self.access, &self.key]
            .iter()
            .all(|token| {
                token.len() == 43
                    && token
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PairRequest {
    origin: String,
    candidate: Owner,
    replace: bool,
}

pub fn valid_request(request: &PairRequest) -> bool {
    if request.origin.len() > 260 || !request.candidate.valid() {
        return false;
    }
    let Ok(url) = tauri::Url::parse(&request.origin) else {
        return false;
    };
    (url.scheme() == "https"
        || (url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        && url.origin().ascii_serialization() == request.origin
}

pub struct Store {
    file: PathBuf,
    exclusive: Mutex<()>,
}

impl Store {
    pub fn new(directory: PathBuf) -> Self {
        Self {
            file: directory.join("screeninvite-device-profiles.json"),
            exclusive: Mutex::new(()),
        }
    }

    pub fn pair(&self, request: PairRequest) -> io::Result<Owner> {
        let _guard = self
            .exclusive
            .lock()
            .map_err(|_| io::Error::other("device store unavailable"))?;
        let mut profiles = load(&self.file)?;
        if !request.replace {
            if let Some(existing) = profiles.get(&request.origin) {
                if existing.valid() {
                    return Ok(existing.clone());
                }
            }
        }
        if profiles.len() >= MAX_PROFILES && !profiles.contains_key(&request.origin) {
            return Err(io::Error::other("too many device profiles"));
        }
        profiles.insert(request.origin, request.candidate.clone());
        save(&self.file, &profiles)?;
        Ok(request.candidate)
    }
}

fn load(path: &Path) -> io::Result<BTreeMap<String, Owner>> {
    match File::open(path) {
        Ok(file) => {
            let mut bytes = Vec::new();
            file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
            if bytes.len() as u64 > MAX_BYTES {
                return Err(io::Error::other("device store too large"));
            }
            serde_json::from_slice(&bytes).map_err(io::Error::other)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(error) => Err(error),
    }
}

fn save(path: &Path, profiles: &BTreeMap<String, Owner>) -> io::Result<()> {
    let directory = path
        .parent()
        .ok_or_else(|| io::Error::other("missing device directory"))?;
    fs::create_dir_all(directory)?;
    let temporary = directory.join(format!(
        ".screeninvite-device-{}.tmp",
        crate::online_control::new_token()
    ));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        serde_json::to_writer(&mut file, profiles).map_err(io::Error::other)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profile_survives_restart_and_only_explicit_replacement_rotates_it() {
        let directory = std::env::temp_dir().join(crate::online_control::new_token());
        let options = |value: &str, replace| {
            let token = value.repeat(43);
            PairRequest {
                origin: "https://screeninvite.example.com".to_owned(),
                candidate: Owner {
                    id: token.clone(),
                    owner: token.clone(),
                    access: token.clone(),
                    key: token,
                },
                replace,
            }
        };
        assert!(valid_request(&options("A", false)));
        let first = Store::new(directory.clone())
            .pair(options("A", false))
            .unwrap();
        let reopened = Store::new(directory.clone());
        assert_eq!(reopened.pair(options("B", false)).unwrap(), first);
        let rotated = reopened.pair(options("B", true)).unwrap();
        assert_ne!(rotated, first);
        assert_eq!(
            Store::new(directory.clone())
                .pair(options("A", false))
                .unwrap(),
            rotated
        );
        fs::remove_file(reopened.file).unwrap();
        fs::remove_dir(directory).unwrap();
    }
}
