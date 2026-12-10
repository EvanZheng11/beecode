//! Compile-time trust anchor configuration shared between `codeg` and
//! `codeg-computer-helper`.

/// The helper's designated requirement, compiled into release builds.
pub const HELPER_REQUIREMENT: Option<&str> = option_env!("CODEG_COMPUTER_HELPER_REQUIREMENT");

/// The peer's designated requirement, compiled into release builds.
pub const PEER_REQUIREMENT: Option<&str> = option_env!("CODEG_COMPUTER_PEER_REQUIREMENT");

/// This build's Team ID, compiled into release builds with the requirement:
/// the helper is launched only as a Developer ID build of this team.
pub const HELPER_TEAM_ID: Option<&str> = option_env!("CODEG_COMPUTER_TEAM_ID");

/// The certificate anchor of a self-signed build: the SHA-1 of its signing
/// (leaf) certificate, 40 hex digits — what a requirement names as
/// `certificate leaf = H"…"`.
pub const CERT_SHA1: Option<&str> = option_env!("CODEG_COMPUTER_CERT_SHA1");

const _: () = assert!(
    HELPER_REQUIREMENT.is_none() || HELPER_TEAM_ID.is_some() || CERT_SHA1.is_some(),
    "CODEG_COMPUTER_HELPER_REQUIREMENT needs a trust anchor: CODEG_COMPUTER_TEAM_ID or \
     CODEG_COMPUTER_CERT_SHA1"
);

/// What this build trusts the other side of the helper's socket to be signed
/// with, decided at compile time by the release build's environment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trust<'a> {
    /// A development build: no anchor, no requirement, no signature checked.
    Development,
    /// A paid Developer ID build: this Team ID.
    TeamId { team_id: &'a str },
    /// A self-signed certificate build: this signing certificate.
    Certificate { sha1: &'a str },
}

/// This build's trust mode.
pub fn trust() -> Result<Trust<'static>, String> {
    trust_of(
        HELPER_REQUIREMENT,
        PEER_REQUIREMENT,
        HELPER_TEAM_ID,
        CERT_SHA1,
    )
}

/// [`trust`], over the four values themselves, so its rules can be read — and
/// checked — without a build of each kind.
pub fn trust_of<'a>(
    helper_requirement: Option<&'a str>,
    peer_requirement: Option<&'a str>,
    team_id: Option<&'a str>,
    cert_sha1: Option<&'a str>,
) -> Result<Trust<'a>, String> {
    for (name, value) in [
        ("CODEG_COMPUTER_HELPER_REQUIREMENT", helper_requirement),
        ("CODEG_COMPUTER_PEER_REQUIREMENT", peer_requirement),
        ("CODEG_COMPUTER_TEAM_ID", team_id),
        ("CODEG_COMPUTER_CERT_SHA1", cert_sha1),
    ] {
        if value.is_some_and(|value| value.trim().is_empty()) {
            return Err(format!(
                "{name} 被显式设置成了空值（只有空白）；只有确实没有设置这四个变量的构建\
                 才是开发构建，显式空值一律拒绝"
            ));
        }
    }
    let helper_requirement = filled(helper_requirement);
    let peer_requirement = filled(peer_requirement);
    let team_id = filled(team_id);
    let cert_sha1 = filled(cert_sha1);
    match (team_id, cert_sha1) {
        (None, None) => {
            if helper_requirement.is_some() || peer_requirement.is_some() {
                return Err(
                    "配置了 requirement 却没有信任锚（CODEG_COMPUTER_TEAM_ID 或 \
                     CODEG_COMPUTER_CERT_SHA1）"
                        .into(),
                );
            }
            Ok(Trust::Development)
        }
        (Some(_), Some(_)) => {
            Err("同时配置了 CODEG_COMPUTER_TEAM_ID 与 CODEG_COMPUTER_CERT_SHA1；两者互斥".into())
        }
        (Some(team_id), None) => {
            if helper_requirement.is_none() {
                return Err(
                    "配置了 CODEG_COMPUTER_TEAM_ID 却没有 CODEG_COMPUTER_HELPER_REQUIREMENT".into(),
                );
            }
            Ok(Trust::TeamId { team_id })
        }
        (None, Some(sha1)) => {
            if !is_sha1(sha1) {
                return Err(format!(
                    "CODEG_COMPUTER_CERT_SHA1 不是 40 位十六进制：{sha1}"
                ));
            }
            if helper_requirement.is_none() || peer_requirement.is_none() {
                return Err("证书模式必须同时配置 CODEG_COMPUTER_HELPER_REQUIREMENT 与 \
                     CODEG_COMPUTER_PEER_REQUIREMENT"
                    .into());
            }
            Ok(Trust::Certificate { sha1 })
        }
    }
}

fn filled(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn is_sha1(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Checks whether the peer's leaf certificate SHA-1 matches the build's anchor.
#[cfg(target_os = "macos")]
pub fn anchor_matches(trust: &Trust<'_>, leaf_sha1: Option<&str>) -> Result<(), String> {
    let Trust::Certificate { sha1 } = trust else {
        return Ok(());
    };
    match leaf_sha1 {
        Some(leaf) if leaf.eq_ignore_ascii_case(sha1) => Ok(()),
        Some(leaf) => Err(format!(
            "对端的签名证书指纹是 {leaf}，不是本构建信任的 {sha1}"
        )),
        None => Err(format!(
            "对端的签名没有证书（Adhoc），不是本构建信任的自签名证书 {sha1}"
        )),
    }
}
