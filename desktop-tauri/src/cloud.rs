use serde_json::{Map, Value};
use url::Url;

use crate::qr::qr_data_url;

#[derive(Clone, Debug)]
pub struct CachedWebEntry {
    pub profile: String,
    pub origin: String,
    pub web_origin: String,
}

fn allowed_fields(action: &str) -> Option<&'static [&'static str]> {
    Some(match action {
        "status" | "entitlement" | "logout" | "migrate-credentials" | "devices" => &[],
        "capabilities" | "sponsorship" | "forgot" => &["origin"],
        "set-enabled" => &["enabled"],
        "open-web" => &["origin", "account_id", "gateway_id", "expected_revision", "web_origin"],
        "web-access" => &["origin", "account_id", "gateway_id", "allowed", "expected_revision"],
        "delete-device" => &["origin", "account_id", "gateway_id", "binding_id"],
        "rename-device" => &["origin", "account_id", "gateway_id", "binding_id", "device_alias"],
        "signup-code" => &["origin", "login"],
        "signup-verify" => &["origin", "login", "verification_code"],
        "access" => &["binding_id", "allowed", "expected_revision", "confirm_pairing", "replace_binding_id"],
        "login" => &["origin", "login", "password", "name"],
        "register" => &["origin", "login", "password", "registration_token"],
        "redeem" => &["code"],
        _ => return None,
    })
}

fn is_profile_action(action: &str) -> bool {
    matches!(
        action,
        "status"
            | "entitlement"
            | "logout"
            | "migrate-credentials"
            | "open-web"
            | "web-access"
            | "delete-device"
            | "rename-device"
            | "devices"
            | "access"
            | "redeem"
            | "set-enabled"
    )
}

fn field_limit(key: &str) -> usize {
    match key {
        "origin" | "web_origin" => 2048,
        "login" => 320,
        "password" => 1024,
        "name" | "code" => 128,
        "binding_id" | "replace_binding_id" | "account_id" | "gateway_id" => 36,
        "verification_code" => 6,
        "registration_token" => 43,
        _ => 4096,
    }
}

pub fn is_exact_https_origin(value: &str) -> bool {
    if value.len() > 2048 || !value.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return false;
    }
    match Url::parse(value) {
        Ok(u) => {
            u.scheme() == "https"
                && u.origin().ascii_serialization() == value
                && u.as_str() == format!("{value}/")
                && u.username().is_empty()
                && u.password().is_none()
        }
        Err(_) => false,
    }
}

fn is_hex(s: &str, len: usize, upper_allowed: bool) -> bool {
    s.len() == len
        && s.bytes().all(|b| match b {
            b'0'..=b'9' | b'a'..=b'f' => true,
            b'A'..=b'F' => upper_allowed,
            _ => false,
        })
}

pub fn is_uuid_lower(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !matches!(b, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    true
}

pub fn validate_cloud(input: Option<Value>) -> Result<(Map<String, Value>, Option<String>), String> {
    let raw = match input {
        None | Some(Value::Null) => Value::Object(Map::from_iter([(
            "action".to_string(),
            Value::String("status".to_string()),
        )])),
        Some(v) => v,
    };
    let mut obj = raw
        .as_object()
        .cloned()
        .ok_or_else(|| "Invalid cloud operation".to_string())?;

    let action = match obj.get("action") {
        None => "status".to_string(),
        Some(Value::String(s)) => s.clone(),
        _ => return Err("Invalid cloud operation".to_string()),
    };
    let allowed = allowed_fields(&action).ok_or_else(|| "Invalid cloud operation".to_string())?;

    for key in obj.keys() {
        if key != "action"
            && key != "dataDir"
            && !allowed.contains(&key.as_str())
            && !(key == "profile_id" && is_profile_action(&action))
        {
            return Err("Invalid cloud operation".to_string());
        }
    }

    let requested_data_dir = if let Some(val) = obj.remove("dataDir") {
        let s = val
            .as_str()
            .ok_or_else(|| "Invalid cloud operation".to_string())?;
        if s.is_empty() || s.len() > 32768 || s.contains('\0') {
            return Err("Invalid cloud operation".to_string());
        }
        Some(s.to_string())
    } else {
        None
    };

    if let Some(pid) = obj.get("profile_id") {
        let s = pid
            .as_str()
            .ok_or_else(|| "Invalid cloud profile".to_string())?;
        if !is_hex(s, 64, false) {
            return Err("Invalid cloud profile".to_string());
        }
    }
    if action == "set-enabled" && !obj.contains_key("profile_id") {
        return Err("Invalid cloud profile".to_string());
    }

    const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;
    for &key in allowed {
        if key == "name" && !obj.contains_key(key) {
            continue;
        }
        if action == "access"
            && (key == "confirm_pairing" || key == "replace_binding_id")
            && !obj.contains_key(key)
        {
            continue;
        }
        let val = obj
            .get(key)
            .ok_or_else(|| format!("Invalid cloud field: {key}"))?;
        if key == "confirm_pairing" {
            if val.as_bool() != Some(true)
                || obj.get("allowed").and_then(|v| v.as_bool()) != Some(true)
            {
                return Err("Invalid pairing confirmation".to_string());
            }
            continue;
        }
        if key == "allowed" || key == "enabled" {
            if val.as_bool().is_none() {
                return Err("Invalid cloud switch".to_string());
            }
            continue;
        }
        if key == "expected_revision" {
            let num = val
                .as_u64()
                .ok_or_else(|| "Invalid cloud access revision".to_string())?;
            if num > MAX_SAFE_INT || (action == "web-access" && num == MAX_SAFE_INT) {
                return Err("Invalid cloud access revision".to_string());
            }
            continue;
        }
        let s = val
            .as_str()
            .ok_or_else(|| format!("Invalid cloud field: {key}"))?;
        if key == "device_alias" {
            if s.chars().count() > 80
                || s.chars().any(|ch| ch.is_control() || ch == '\u{2028}' || ch == '\u{2029}')
            {
                return Err(format!("Invalid cloud field: {key}"));
            }
        } else if s.is_empty() || s.len() > field_limit(key) || s.contains('\0') {
            return Err(format!("Invalid cloud field: {key}"));
        }
    }

    if let Some(origin) = obj.get("origin").and_then(|v| v.as_str()) {
        if !is_exact_https_origin(origin) {
            return Err("An exact HTTPS origin is required".to_string());
        }
    }
    if let Some(web_origin) = obj.get("web_origin").and_then(|v| v.as_str()) {
        if !is_exact_https_origin(web_origin) {
            return Err("An exact HTTPS origin is required".to_string());
        }
    }
    if let Some(binding_id) = obj.get("binding_id").and_then(|v| v.as_str()) {
        if !is_uuid_lower(binding_id) {
            return Err("Invalid cloud binding".to_string());
        }
    }
    for key in ["account_id", "gateway_id", "replace_binding_id"] {
        if let Some(s) = obj.get(key).and_then(|v| v.as_str()) {
            if !is_uuid_lower(s) {
                return Err(format!("Invalid cloud field: {key}"));
            }
        }
    }
    if let Some(rep) = obj.get("replace_binding_id").and_then(|v| v.as_str()) {
        let confirmed = obj.get("confirm_pairing").and_then(|v| v.as_bool()) == Some(true);
        let same = obj.get("binding_id").and_then(|v| v.as_str()) == Some(rep);
        if !confirmed || same {
            return Err("Invalid replacement binding".to_string());
        }
    }
    if action == "signup-verify" {
        let code = obj
            .get("verification_code")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err("Enter the six-digit email verification code.".to_string());
        }
    }
    if action == "register" {
        let tok = obj
            .get("registration_token")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if tok.len() != 43
            || !tok
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("Invalid cloud field: registration_token".to_string());
        }
    }

    obj.insert("action".to_string(), Value::String(action));
    Ok((obj, requested_data_dir))
}

pub fn advertised_web_origin(capabilities: &Value) -> String {
    let entry = capabilities.get("web_client");
    let enabled = entry.and_then(|v| v.get("enabled")).and_then(|v| v.as_bool()) == Some(true);
    let origin = entry.and_then(|v| v.get("origin")).and_then(|v| v.as_str());
    match (enabled, origin) {
        (true, Some(o)) if is_exact_https_origin(o) => o.to_string(),
        _ => String::new(),
    }
}

pub fn with_web_address_qr(mut capabilities: Value) -> Value {
    let origin = advertised_web_origin(&capabilities);
    let image = if origin.is_empty() {
        String::new()
    } else {
        qr_data_url(&origin).unwrap_or_default()
    };
    if let Some(obj) = capabilities.as_object_mut() {
        obj.insert("web_address_qr_image".to_string(), Value::String(image));
    }
    capabilities
}

pub fn web_open_allowed(
    request: &Map<String, Value>,
    current: &Value,
    entry: &CachedWebEntry,
) -> bool {
    let req_origin = request.get("origin").and_then(|v| v.as_str());
    let req_web_origin = request.get("web_origin").and_then(|v| v.as_str());
    if req_origin != Some(entry.origin.as_str()) || req_web_origin != Some(entry.web_origin.as_str()) {
        return false;
    }
    if current.get("configured").and_then(|v| v.as_bool()) != Some(true) {
        return false;
    }
    if let Some(pid) = request.get("profile_id").and_then(|v| v.as_str()) {
        if current.get("profile_id").and_then(|v| v.as_str()) != Some(pid) {
            return false;
        }
    }
    if current.get("enabled").and_then(|v| v.as_bool()) == Some(false) {
        return false;
    }
    for key in ["origin", "account_id", "gateway_id"] {
        if request.get(key) != current.get(key) {
            return false;
        }
    }
    let web_access = match current.get("web_access") {
        Some(v) => v,
        None => return false,
    };
    web_access.get("allowed").and_then(|v| v.as_bool()) == Some(true)
        && web_access
            .get("error")
            .and_then(|v| v.as_str())
            .map(|s| s.is_empty())
            .unwrap_or(true)
        && web_access.get("revision") == request.get("expected_revision")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn validates_exact_https_origins_and_strips_data_dir() {
        let (req, dir) = validate_cloud(Some(json!({
            "action": "capabilities",
            "origin": "https://bridge.apijr.xyz",
            "dataDir": "C:\\data"
        })))
        .expect("valid");
        assert_eq!(dir.as_deref(), Some("C:\\data"));
        assert!(!req.contains_key("dataDir"));

        assert!(validate_cloud(Some(json!({
            "action": "capabilities",
            "origin": "http://bridge.apijr.xyz"
        })))
        .is_err());

        assert!(validate_cloud(Some(json!({
            "action": "capabilities",
            "origin": "https://bridge.apijr.xyz/path"
        })))
        .is_err());
    }
}
