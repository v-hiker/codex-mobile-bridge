use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use qrcode::{Color, EcLevel, QrCode};
use serde_json::Value;

/// Generates a PNG data URL (320px-scaled QR with EC level M and 4-module quiet zone)
/// matching desktop/features/connections/qr.cjs.
pub fn qr_data_url(text: &str) -> Result<String, String> {
    let code = QrCode::with_error_correction_level(text.as_bytes(), EcLevel::M)
        .map_err(|e| format!("Failed to encode QR code: {e}"))?;
    let modules = code.width();
    let quiet = 4usize;
    let total_modules = modules + quiet * 2;
    let scale = (320usize / total_modules).max(4);
    let dim = total_modules * scale;

    let mut pixels = vec![255u8; dim * dim];
    for my in 0..modules {
        for mx in 0..modules {
            if code[(mx, my)] == Color::Dark {
                let px0 = (mx + quiet) * scale;
                let py0 = (my + quiet) * scale;
                for dy in 0..scale {
                    let row = (py0 + dy) * dim;
                    for dx in 0..scale {
                        pixels[row + px0 + dx] = 0;
                    }
                }
            }
        }
    }

    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, dim as u32, dim as u32);
        encoder.set_color(png::ColorType::Grayscale);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header error: {e}"))?;
        writer
            .write_image_data(&pixels)
            .map_err(|e| format!("PNG encode error: {e}"))?;
    }

    Ok(format!("data:image/png;base64,{}", BASE64.encode(&png_bytes)))
}

/// Strips `url` from pairing grant JSON and attaches local `image` data URL.
pub fn pairing_image(grant: Value) -> Result<Value, String> {
    let mut obj = grant
        .as_object()
        .cloned()
        .ok_or_else(|| "Invalid pairing grant payload".to_string())?;
    let url = obj
        .remove("url")
        .and_then(|v| v.as_str().map(str::to_string))
        .ok_or_else(|| "Pairing grant missing url".to_string())?;
    let image = qr_data_url(&url)?;
    obj.insert("image".to_string(), Value::String(image));
    Ok(Value::Object(obj))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn generates_valid_png_data_url_and_strips_grant_url() {
        let out = pairing_image(json!({
            "id": "grant-1",
            "state": "active",
            "url": "bridge-pair:v1:1234"
        }))
        .expect("pairing image");
        assert!(out.get("url").is_none());
        let img = out["image"].as_str().expect("image string");
        assert!(img.starts_with("data:image/png;base64,"));
        let decoded = BASE64
            .decode(img.trim_start_matches("data:image/png;base64,"))
            .expect("base64");
        assert_eq!(&decoded[..8], b"\x89PNG\r\n\x1a\n");
    }
}
