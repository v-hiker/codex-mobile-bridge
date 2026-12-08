use base64::Engine as _;
use std::{env, fs, path::PathBuf};

fn read_app_version(pkg_path: &PathBuf) -> String {
    let raw = fs::read_to_string(pkg_path).expect("failed to read ../package.json");
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("\"version\"") {
            if let Some(after_colon) = rest.trim_start().strip_prefix(':') {
                let val = after_colon.trim().trim_end_matches(',').trim();
                if val.starts_with('"') && val.ends_with('"') && val.len() >= 2 {
                    return val[1..val.len() - 1].to_string();
                }
            }
        }
    }
    panic!("could not find \"version\" in ../package.json");
}

fn numeric_file_version(semver: &str) -> String {
    let core = semver.split(['-', '+']).next().unwrap_or("0.0.0");
    let mut parts: Vec<u16> = core
        .split('.')
        .filter_map(|p| p.parse::<u16>().ok())
        .take(3)
        .collect();
    while parts.len() < 3 {
        parts.push(0);
    }
    format!("{}.{}.{}.0", parts[0], parts[1], parts[2])
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let root_dir = manifest_dir.parent().expect("missing workspace root");

    let pkg_path = root_dir.join("package.json");
    let ico_path = root_dir.join("desktop").join("assets").join("icon.ico");
    let icon_png_path = root_dir.join("web").join("icon-ui.png");
    let stop_ps1_path = root_dir.join("desktop").join("nsis-stop-instances.ps1");
    let ui_html_path = manifest_dir.join("ui").join("index.html");

    println!("cargo:rerun-if-changed={}", pkg_path.display());
    println!("cargo:rerun-if-changed={}", ico_path.display());
    println!("cargo:rerun-if-changed={}", icon_png_path.display());
    println!("cargo:rerun-if-changed={}", stop_ps1_path.display());
    println!("cargo:rerun-if-changed={}", ui_html_path.display());

    let app_version = read_app_version(&pkg_path);
    let file_version = numeric_file_version(&app_version);
    println!("cargo:rustc-env=CMB_APP_VERSION={app_version}");

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let png_bytes = fs::read(&icon_png_path).expect("failed to read ../web/icon-ui.png");
    let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
    fs::write(out_dir.join("icon_ui_b64.txt"), b64).expect("failed to write icon_ui_b64.txt");

    let manifest = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity
    version="1.0.0.0"
    processorArchitecture="*"
    name="io.github.try2love.codexmobilebridge.installer"
    type="win32"
  />
  <description>Codex Mobile Bridge Installer</description>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity
        type="win32"
        name="Microsoft.Windows.Common-Controls"
        version="6.0.0.0"
        processorArchitecture="*"
        publicKeyToken="6595b64144ccf1df"
        language="*"
      />
    </dependentAssembly>
  </dependency>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false" />
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2</dpiAwareness>
      <longPathAware xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">true</longPathAware>
    </windowsSettings>
  </application>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application>
      <supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}" />
      <supportedOS Id="{1f676c76-80e1-4239-95bb-83d0f6d0da78}" />
      <supportedOS Id="{4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38}" />
      <supportedOS Id="{35138b9a-5d96-4fbd-8e2d-a2440225f93a}" />
    </application>
  </compatibility>
</assembly>"#;

    let mut res = tauri_winres::WindowsResource::new();
    res.set_icon_with_id(&ico_path.to_string_lossy(), "1");
    res.set("ProductName", "Codex Mobile Bridge");
    res.set("FileDescription", "Codex Mobile Bridge Installer");
    res.set("CompanyName", "Codex Mobile Bridge");
    res.set("ProductVersion", &app_version);
    res.set("FileVersion", &file_version);
    res.set("OriginalFilename", "Codex-Mobile-Bridge-Setup.exe");
    res.set_manifest(manifest);
    res.compile().expect("failed to compile Windows resources");
}
