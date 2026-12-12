use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

pub const FOOTER_MAGIC: &[u8; 8] = b"CMBINST1";
pub const FOOTER_SIZE: u64 = 64;
pub const PAYLOAD_MAGIC: &[u8; 8] = b"CMBPKG1\0";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PayloadFooter {
    pub payload_offset: u64,
    pub payload_len: u64,
    pub payload_sha256: [u8; 32],
    pub unpacked_bytes: u64,
}

pub fn validate_rel_path(rel: &str) -> Result<PathBuf, String> {
    if rel.is_empty() {
        return Err("empty archive entry path".to_string());
    }
    if rel.starts_with('/') || rel.ends_with('/') {
        return Err(format!("leading or trailing slash in archive path: {rel}"));
    }
    if rel.contains('\\') || rel.contains(':') || rel.contains('\0') {
        return Err(format!("invalid character in archive path: {rel}"));
    }
    if rel.chars().any(|c| (c as u32) < 0x20) {
        return Err(format!("control character in archive path: {rel}"));
    }
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("unsafe segment in archive path: {rel}"));
        }
    }
    let candidate = Path::new(rel);
    if candidate.is_absolute() {
        return Err(format!("absolute archive path rejected: {rel}"));
    }
    let mut clean = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(part) => {
                if part.is_empty() {
                    return Err(format!("empty segment in archive path: {rel}"));
                }
                clean.push(part);
            }
            Component::CurDir | Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("unsafe path component in archive path: {rel}"));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("empty normalized archive path".to_string());
    }
    Ok(clean)
}

pub fn read_footer(exe_path: &Path) -> Result<Option<PayloadFooter>, String> {
    let mut file = File::open(exe_path).map_err(|e| format!("failed to open {}: {e}", exe_path.display()))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("failed to stat {}: {e}", exe_path.display()))?
        .len();
    if file_len < FOOTER_SIZE {
        return Ok(None);
    }
    file.seek(SeekFrom::End(-(FOOTER_SIZE as i64)))
        .map_err(|e| format!("seek footer failed: {e}"))?;
    let mut buf = [0u8; FOOTER_SIZE as usize];
    file.read_exact(&mut buf)
        .map_err(|e| format!("read footer failed: {e}"))?;

    if &buf[0..8] != FOOTER_MAGIC {
        return Ok(None);
    }

    let payload_offset = u64::from_le_bytes(buf[8..16].try_into().unwrap());
    let payload_len = u64::from_le_bytes(buf[16..24].try_into().unwrap());
    let mut payload_sha256 = [0u8; 32];
    payload_sha256.copy_from_slice(&buf[24..56]);
    let unpacked_bytes = u64::from_le_bytes(buf[56..64].try_into().unwrap());

    if payload_offset == 0 || payload_len == 0 {
        return Ok(None);
    }
    let expected_end = payload_offset
        .checked_add(payload_len)
        .and_then(|v| v.checked_add(FOOTER_SIZE))
        .ok_or_else(|| "installer footer overflow".to_string())?;
    if expected_end != file_len {
        return Err(format!(
            "installer payload bounds mismatch (expected end {expected_end}, file size {file_len})"
        ));
    }

    Ok(Some(PayloadFooter {
        payload_offset,
        payload_len,
        payload_sha256,
        unpacked_bytes,
    }))
}

pub fn verify_payload_sha256<F>(
    exe_path: &Path,
    footer: &PayloadFooter,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64),
{
    let mut file = File::open(exe_path).map_err(|e| format!("open exe failed: {e}"))?;
    file.seek(SeekFrom::Start(footer.payload_offset))
        .map_err(|e| format!("seek payload failed: {e}"))?;
    let mut reader = file.take(footer.payload_len);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    let mut processed = 0u64;
    loop {
        let n = reader.read(&mut buf).map_err(|e| format!("read payload failed: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        processed += n as u64;
        on_progress(processed, footer.payload_len);
    }
    if processed != footer.payload_len {
        return Err(format!(
            "truncated installer payload ({processed} of {} bytes)",
            footer.payload_len
        ));
    }
    let digest: [u8; 32] = hasher.finalize().into();
    if digest != footer.payload_sha256 {
        return Err("installer payload SHA-256 checksum verification failed".to_string());
    }
    Ok(())
}

pub fn extract_payload<F>(
    exe_path: &Path,
    footer: &PayloadFooter,
    target_dir: &Path,
    mut on_progress: F,
) -> Result<Vec<String>, String>
where
    F: FnMut(u64, u64, &str),
{
    fs::create_dir_all(target_dir)
        .map_err(|e| format!("failed to create install dir {}: {e}", target_dir.display()))?;

    let mut file = File::open(exe_path).map_err(|e| format!("open exe failed: {e}"))?;
    file.seek(SeekFrom::Start(footer.payload_offset))
        .map_err(|e| format!("seek payload failed: {e}"))?;
    let bounded = file.take(footer.payload_len);
    let mut decoder = GzDecoder::new(BufReader::with_capacity(65536, bounded));

    let mut hdr = [0u8; 20];
    decoder
        .read_exact(&mut hdr)
        .map_err(|e| format!("failed to read payload header: {e}"))?;
    if &hdr[0..8] != PAYLOAD_MAGIC {
        return Err("invalid installer payload header magic".to_string());
    }
    let file_count = u32::from_le_bytes(hdr[8..12].try_into().unwrap()) as usize;
    let total_bytes = u64::from_le_bytes(hdr[12..20].try_into().unwrap());
    let progress_total = total_bytes.max(footer.unpacked_bytes).max(1);

    let mut written_total = 0u64;
    let mut installed_paths = Vec::with_capacity(file_count);
    let mut copy_buf = vec![0u8; 65536];

    for _ in 0..file_count {
        let mut len_buf = [0u8; 2];
        decoder
            .read_exact(&mut len_buf)
            .map_err(|e| format!("failed to read entry path length: {e}"))?;
        let path_len = u16::from_le_bytes(len_buf) as usize;
        if path_len == 0 || path_len > 4096 {
            return Err(format!("invalid archive path length: {path_len}"));
        }
        let mut path_bytes = vec![0u8; path_len];
        decoder
            .read_exact(&mut path_bytes)
            .map_err(|e| format!("failed to read entry path: {e}"))?;
        let rel_posix = String::from_utf8(path_bytes)
            .map_err(|e| format!("non-UTF8 archive path: {e}"))?;
        let rel_path = validate_rel_path(&rel_posix)?;

        let mut size_buf = [0u8; 8];
        decoder
            .read_exact(&mut size_buf)
            .map_err(|e| format!("failed to read entry size: {e}"))?;
        let file_size = u64::from_le_bytes(size_buf);

        let dst_path = target_dir.join(&rel_path);
        if let Some(parent) = dst_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create dir {}: {e}", parent.display()))?;
        }

        let mut out = create_install_file(&dst_path)?;
        let mut remaining = file_size;
        while remaining > 0 {
            let want = remaining.min(copy_buf.len() as u64) as usize;
            decoder
                .read_exact(&mut copy_buf[..want])
                .map_err(|e| format!("failed to decompress {rel_posix}: {e}"))?;
            out.write_all(&copy_buf[..want])
                .map_err(|e| format!("failed to write {rel_posix}: {e}"))?;
            remaining -= want as u64;
            written_total += want as u64;
            on_progress(written_total.min(progress_total), progress_total, &rel_posix);
        }
        out.flush()
            .map_err(|e| format!("failed to flush {rel_posix}: {e}"))?;
        if file_size == 0 {
            on_progress(written_total.min(progress_total), progress_total, &rel_posix);
        }
        installed_paths.push(rel_posix);
    }

    // Drain gzip trailer so CRC32 / ISIZE validation always executes.
    let mut trailer_buf = [0u8; 64];
    let extra = decoder
        .read(&mut trailer_buf)
        .map_err(|e| format!("payload integrity trailer error: {e}"))?;
    if extra != 0 {
        return Err("unexpected trailing bytes in compressed payload stream".to_string());
    }
    if written_total != total_bytes {
        return Err(format!(
            "unpacked byte count mismatch (expected {total_bytes}, got {written_total})"
        ));
    }

    cleanup_stale_files(target_dir);
    Ok(installed_paths)
}

fn clear_readonly_if_needed(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

fn is_locked_file_error(err: &std::io::Error) -> bool {
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
        || err.kind() == std::io::ErrorKind::PermissionDenied
}

#[cfg(windows)]
fn schedule_delete_on_reboot(path: &Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_DELAY_UNTIL_REBOOT};
    use windows_core::PCWSTR;
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = MoveFileExW(
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            MOVEFILE_DELAY_UNTIL_REBOOT,
        );
    }
}

#[cfg(not(windows))]
fn schedule_delete_on_reboot(_path: &Path) {}

fn displace_locked_file(dst_path: &Path) -> std::io::Result<()> {
    let parent = dst_path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::Other, "missing parent directory")
    })?;
    let name = dst_path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let pid = std::process::id();
    for seq in 0..64u32 {
        let candidate = parent.join(format!("{name}.stale.{pid}.{seq}"));
        if candidate.exists() {
            continue;
        }
        clear_readonly_if_needed(dst_path);
        fs::rename(dst_path, &candidate)?;
        schedule_delete_on_reboot(&candidate);
        return Ok(());
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "exhausted stale rename slots",
    ))
}

fn create_install_file(dst_path: &Path) -> Result<File, String> {
    let mut last_err = match File::create(dst_path) {
        Ok(f) => return Ok(f),
        Err(e) => e,
    };
    if !is_locked_file_error(&last_err) || !dst_path.exists() {
        return Err(format!("failed to write {}: {last_err}", dst_path.display()));
    }
    clear_readonly_if_needed(dst_path);
    for attempt in 0..4 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        match File::create(dst_path) {
            Ok(f) => return Ok(f),
            Err(e) if is_locked_file_error(&e) => last_err = e,
            Err(e) => return Err(format!("failed to write {}: {e}", dst_path.display())),
        }
    }
    if displace_locked_file(dst_path).is_ok() {
        return File::create(dst_path)
            .map_err(|e| format!("failed to write {}: {e}", dst_path.display()));
    }
    Err(format!("failed to write {}: {last_err}", dst_path.display()))
}

pub fn cleanup_stale_files(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            cleanup_stale_files(&path);
        } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if name.contains(".stale.") {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

pub fn write_uninstaller_stub(
    exe_path: &Path,
    footer: &PayloadFooter,
    dest_path: &Path,
) -> Result<(), String> {
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create uninstaller parent dir: {e}"))?;
    }
    let src = File::open(exe_path).map_err(|e| format!("failed to open installer exe: {e}"))?;
    let mut reader = src.take(footer.payload_offset);
    let mut dst = File::create(dest_path)
        .map_err(|e| format!("failed to write uninstaller {}: {e}", dest_path.display()))?;
    let copied = std::io::copy(&mut reader, &mut dst)
        .map_err(|e| format!("failed to copy uninstaller stub: {e}"))?;
    if copied != footer.payload_offset {
        return Err(format!(
            "short uninstaller stub write ({copied} of {} bytes)",
            footer.payload_offset
        ));
    }
    dst.flush().map_err(|e| format!("flush uninstaller failed: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;

    fn pack_entries(entries: &[(&str, &[u8])]) -> (Vec<u8>, u64) {
        let total: u64 = entries.iter().map(|(_, d)| d.len() as u64).sum();
        let mut raw = Vec::new();
        raw.extend_from_slice(PAYLOAD_MAGIC);
        raw.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        raw.extend_from_slice(&total.to_le_bytes());
        for (rel, data) in entries {
            let bytes = rel.as_bytes();
            raw.extend_from_slice(&(bytes.len() as u16).to_le_bytes());
            raw.extend_from_slice(bytes);
            raw.extend_from_slice(&(data.len() as u64).to_le_bytes());
            raw.extend_from_slice(data);
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&raw).unwrap();
        let gz = encoder.finish().unwrap();
        (gz, total)
    }

    fn build_fake_installer(stub: &[u8], entries: &[(&str, &[u8])], target_exe: &Path) {
        let (gz, total) = pack_entries(entries);
        let sha: [u8; 32] = Sha256::digest(&gz).into();
        let mut f = File::create(target_exe).unwrap();
        f.write_all(stub).unwrap();
        f.write_all(&gz).unwrap();
        f.write_all(FOOTER_MAGIC).unwrap();
        f.write_all(&(stub.len() as u64).to_le_bytes()).unwrap();
        f.write_all(&(gz.len() as u64).to_le_bytes()).unwrap();
        f.write_all(&sha).unwrap();
        f.write_all(&total.to_le_bytes()).unwrap();
    }

    #[test]
    fn roundtrip_verify_extract_and_stub() {
        let tmp = std::env::temp_dir().join(format!("cmb-payload-rt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let installer = tmp.join("Setup.exe");
        let stub = b"MZ-FAKE-PE-STUB-BYTES";
        let entries: &[(&str, &[u8])] = &[
            ("Codex Mobile Bridge.exe", b"hello-exe"),
            ("resources/update-version.json", b"{\"version\":\"2.2.3\"}"),
            ("resources/empty.txt", b""),
        ];
        build_fake_installer(stub, entries, &installer);

        let footer = read_footer(&installer).unwrap().expect("expected footer");
        assert_eq!(footer.payload_offset, stub.len() as u64);

        verify_payload_sha256(&installer, &footer, |_, _| {}).unwrap();

        let install_dir = tmp.join("app");
        let installed = extract_payload(&installer, &footer, &install_dir, |_, _, _| {}).unwrap();
        assert_eq!(installed.len(), 3);
        assert_eq!(fs::read(install_dir.join("Codex Mobile Bridge.exe")).unwrap(), b"hello-exe");
        assert_eq!(
            fs::read(install_dir.join("resources/update-version.json")).unwrap(),
            b"{\"version\":\"2.2.3\"}"
        );
        assert_eq!(fs::read(install_dir.join("resources/empty.txt")).unwrap(), b"");

        let uninstaller = install_dir.join("Uninstall Codex Mobile Bridge.exe");
        write_uninstaller_stub(&installer, &footer, &uninstaller).unwrap();
        assert_eq!(fs::read(&uninstaller).unwrap(), stub);
        assert_eq!(read_footer(&uninstaller).unwrap(), None);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_tampered_payload() {
        let tmp = std::env::temp_dir().join(format!("cmb-payload-tamper-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let installer = tmp.join("Setup.exe");
        let stub = b"MZ-STUB";
        build_fake_installer(stub, &[("a.txt", b"abcdef")], &installer);
        let mut bytes = fs::read(&installer).unwrap();
        bytes[stub.len() + 4] ^= 0xFF;
        fs::write(&installer, &bytes).unwrap();

        let footer = read_footer(&installer).unwrap().unwrap();
        let err = verify_payload_sha256(&installer, &footer, |_, _| {}).unwrap_err();
        assert!(err.contains("SHA-256"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_unsafe_archive_paths() {
        for bad in [
            "",
            "/abs",
            "foo/",
            "../evil",
            "a/../b",
            "a\\b",
            "C:/evil",
            "./a",
            "foo/./bar",
            "bad\0name",
        ] {
            assert!(validate_rel_path(bad).is_err(), "expected rejection for {bad:?}");
        }
        assert!(validate_rel_path("resources/gateway/app.exe").is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn replaces_locked_dll_by_displacing_to_stale_file() {
        use std::os::windows::fs::OpenOptionsExt;

        let tmp = std::env::temp_dir().join(format!("cmb-payload-locked-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let install_dir = tmp.join("app");
        let runtime_dir = install_dir.join("resources").join("gateway").join("_internal");
        fs::create_dir_all(&runtime_dir).unwrap();

        let target_dll = runtime_dir.join("VCRUNTIME140.dll");
        fs::write(&target_dll, b"old-dll-bytes").unwrap();

        // Hold an open handle matching a loaded DLL: read + delete sharing, no write sharing.
        let mut lock_handle = fs::OpenOptions::new()
            .read(true)
            .share_mode(0x0000_0001 | 0x0000_0004)
            .open(&target_dll)
            .unwrap();

        let installer = tmp.join("Setup.exe");
        build_fake_installer(
            b"MZ-STUB",
            &[("resources/gateway/_internal/VCRUNTIME140.dll", b"new-dll-bytes")],
            &installer,
        );
        let footer = read_footer(&installer).unwrap().unwrap();
        let installed = extract_payload(&installer, &footer, &install_dir, |_, _, _| {}).unwrap();
        assert_eq!(installed, vec!["resources/gateway/_internal/VCRUNTIME140.dll"]);
        assert_eq!(fs::read(&target_dll).unwrap(), b"new-dll-bytes");

        // The open handle still reads the displaced old DLL while the path on disk has the new file.
        use std::io::{Read as _, Seek as _, SeekFrom};
        let mut old_buf = Vec::new();
        lock_handle.seek(SeekFrom::Start(0)).unwrap();
        lock_handle.read_to_end(&mut old_buf).unwrap();
        assert_eq!(old_buf, b"old-dll-bytes");

        drop(lock_handle);
        assert!(displace_locked_file(&target_dll).is_ok());
        let stale_entries: Vec<_> = fs::read_dir(&runtime_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains("VCRUNTIME140.dll.stale."))
            .collect();
        assert_eq!(stale_entries.len(), 1);

        cleanup_stale_files(&install_dir);
        assert!(
            !fs::read_dir(&runtime_dir)
                .unwrap()
                .flatten()
                .any(|e| e.file_name().to_string_lossy().contains(".stale."))
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
