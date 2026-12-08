"""Live gateway-wide policy for directory uploads and ordinary file-link downloads."""
from pathlib import Path
from bridge.features.notifications.channels import read_json, write_json

DEFAULT_MIB = 20


def transfer_settings(directory, value=None):
    if directory is None:
        if value is not None: raise ValueError('文件传输设置暂不可用')
        return {'clickDownloadMiB': DEFAULT_MIB}
    path = Path(directory) / 'file-transfer.json'
    if value is not None:
        if (not isinstance(value, dict) or set(value) != {'clickDownloadMiB'}
                or type(value['clickDownloadMiB']) is not int
                or not 1 <= value['clickDownloadMiB'] <= 1048576):
            raise ValueError('下载阈值须为 1–1048576 MiB 的整数')
        write_json(path, value)
    result = read_json(path, {'clickDownloadMiB': DEFAULT_MIB})
    return {'clickDownloadMiB': result['clickDownloadMiB']}


_DISPLAY_MODES = {'recent', 'project'}
_DISPLAY_SOURCES = {'all', 'desktop', 'cli', 'ide', 'wsl'}


def display_preferences(directory, value=None):
    """Read or update non-sensitive cross-origin display preferences (list grouping, source filter)."""
    defaults = {'listMode': 'recent', 'sourceFilter': 'all'}
    if directory is None:
        if value is not None:
            raise ValueError('显示偏好设置暂不可用')
        return defaults
    path = Path(directory) / 'display-preferences.json'
    stored = read_json(path, {})
    current = {
        'listMode': stored.get('listMode') if isinstance(stored, dict) and stored.get('listMode') in _DISPLAY_MODES else defaults['listMode'],
        'sourceFilter': stored.get('sourceFilter') if isinstance(stored, dict) and stored.get('sourceFilter') in _DISPLAY_SOURCES else defaults['sourceFilter'],
    }
    if value is not None:
        if not isinstance(value, dict) or not value or not set(value).issubset({'listMode', 'sourceFilter'}):
            raise ValueError('显示偏好设置无效')
        if 'listMode' in value:
            if value['listMode'] not in _DISPLAY_MODES:
                raise ValueError('列表显示方式无效')
            current['listMode'] = value['listMode']
        if 'sourceFilter' in value:
            if value['sourceFilter'] not in _DISPLAY_SOURCES:
                raise ValueError('会话来源筛选无效')
            current['sourceFilter'] = value['sourceFilter']
        write_json(path, current)
    return current
