/// Language normalization and native-shell translation matching desktop/shared/i18n.js.
pub fn normalize(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.eq_ignore_ascii_case("en") || trimmed.to_ascii_lowercase().starts_with("en-") {
        "en".to_string()
    } else {
        "zh-CN".to_string()
    }
}

pub fn is_english(language: &str) -> bool {
    normalize(language) == "en"
}

pub fn translate<'a>(text: &'a str, language: &str) -> &'a str {
    if !is_english(language) {
        return text;
    }
    match text {
        "Codex 手机网关" => "Codex Mobile Bridge",
        "正在读取状态" => "Loading status",
        "打开控制面板" => "Open control panel",
        "网关运行中" => "Gateway running",
        "端口已占用" => "Port in use",
        "网关未启动" => "Gateway stopped",
        "打开手机访问地址" => "Open phone URL",
        "复制手机访问地址" => "Copy phone URL",
        "停止网关并退出" => "Stop gateway and quit",
        "退出控制面板（保留网关）" => "Quit control panel (keep gateway running)",
        "网关操作未完成" => "Gateway action failed",
        "更新下载缓存" => "Update download cache",
        "确认删除所选缓存？" => "Delete selected downloaded packages?",
        "删除所选缓存" => "Delete selected packages",
        "应用更新" => "App Update",
        "取消" => "Cancel",
        "信任此服务器" => "Trust this server",
        "服务器主机指纹已改变" => "Server host key fingerprint changed",
        "首次连接此服务器" => "First time connecting to this server",
        "请与服务器管理员或控制台中的主机指纹核对。" => "Please verify this fingerprint with the server administrator or control panel.",
        "未保存主机指纹。" => "Host fingerprint was not saved.",
        "检测到关联实例正在运行，是否自动停止并继续更新？" => "Related instances are running. Stop them and continue updating?",
        "自动停止并继续更新" => "Stop and continue updating",
        "正在自动停止关联实例并释放文件锁…" => "Stopping blocking instances and releasing file locks…",
        "点击“自动停止并继续更新”将先尝试正常退出占用网关的关联程序并释放文件锁，然后自动继续安装更新。请确认其中没有正在执行的任务。" => {
            "Clicking \"Stop and continue updating\" will try to quit the blocking apps gracefully to release file locks, then continue installing the update. Make sure no active tasks are running."
        }
        "确认切换到所选版本？" => "Switch to the selected version?",
        "确认返回稳定版？" => "Return to Stable?",
        "确认安装预览版？" => "Install Preview version?",
        "切换版本并重启" => "Switch version and restart",
        "返回稳定版并重启" => "Return to Stable and restart",
        "安装预览版并重启" => "Install Preview and restart",
        "下载并启动安装程序" => "Download and run installer",
        "下载并打开安装包" => "Download and open package",
        "打开官方发布页" => "Open Releases page",
        "下载所选版本" => "Download selected version",
        "地址不可用" => "Address unavailable",
        "切换到桌面端" => "Switch to desktop",
        "切换 ZCode 桌面账号？" => "Switch ZCode desktop account?",
        "将打开或刷新 ZCode 窗口，请先保存草稿。官方远控账号保持不变。" => "This will open or refresh the ZCode window. Save any drafts first. Your official remote control account stays unchanged.",
        _ => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_locale_and_translates_tray_labels() {
        assert_eq!(normalize("en-US"), "en");
        assert_eq!(normalize("EN"), "en");
        assert_eq!(normalize("zh-CN"), "zh-CN");
        assert_eq!(normalize("fr-FR"), "zh-CN");
        assert_eq!(translate("网关运行中", "en"), "Gateway running");
        assert_eq!(translate("网关运行中", "zh-CN"), "网关运行中");
    }
}
