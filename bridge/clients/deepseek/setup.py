"""Recognize our existing Harness insertion without executing YAML expressions."""
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import url2pathname
from bridge.clients.deepseek.provenance import ProvenanceError, plain_path, verify, SUPPORTED_REVISIONS, PROTOCOL

MARKER = '# codex-mobile-bridge desktop adapter'


def without_empty_array(text):
    """Remove only an otherwise empty YAML document's array tokens.

    The native initializer emits comments followed by []. Appending a block
    sequence to that flow sequence is invalid YAML. Do not parse/evaluate user
    expressions, and retain comments and newline placement verbatim.
    """
    tokens = ''.join(line.split('#', 1)[0].strip() for line in text.lstrip('\ufeff').splitlines())
    if tokens != '[]':
        return text
    lines = []
    for line in text.splitlines(keepends=True):
        code, separator, comment = line.partition('#')
        lines.append(code.replace('[', '').replace(']', '') + separator + comment)
    return ''.join(lines)


def _is_our_plugin_entry(entry):
    return (isinstance(entry, dict) and set(entry) == {'insert'}
            and isinstance(entry['insert'], list) and len(entry['insert']) == 1
            and isinstance(entry['insert'][0], dict)
            and entry['insert'][0].get('id') == 'codex-mobile-desktop')


def _parse_flow_object(text, start):
    chars, depth, quoted, escaped = [], 0, False, False
    index = start
    while index < len(text):
        char = text[index]
        if quoted and not escaped and char == '\\':
            continuation = re.match(r'\\\r?\n[ \t]*', text[index:])
            if continuation:
                index += continuation.end()
                continue
        if quoted and not escaped and char in '\r\n':
            folded = re.match(r'(?:\r?\n[ \t]*)+', text[index:])
            if folded:
                while chars and chars[-1] in ' \t':
                    chars.pop()
                # YAML folds one break to a space; empty lines retain line feeds.
                breaks = folded[0].count('\n')
                chars.append(' ' if breaks == 1 else '\\n'*(breaks-1))
                index += folded.end()
                continue
        chars.append(char)
        if quoted:
            if escaped:
                escaped = False
            elif char == '\\':
                escaped = True
            elif char == '"':
                quoted = False
        elif char == '"':
            quoted = True
        elif char in '{[':
            depth += 1
        elif char in '}]':
            depth -= 1
            if depth == 0:
                try:
                    entry = json.loads(''.join(chars), object_pairs_hook=_unique)
                except (ValueError, TypeError):
                    raise ValueError('Harness 接入配置格式无法识别，尚未修改配置') from None
                end = index+1
                if text[end:end+2] == '\r\n':
                    end += 2
                elif text[end:end+1] == '\n':
                    end += 1
                return entry, end
        index += 1
    raise ValueError('Harness 接入配置不完整，尚未修改配置')


def _split_inline_comment(text):
    value = text.rstrip('\r\n').strip()
    if not value or value[0] in '&*!|>{[#':
        raise ValueError('unsupported block scalar')
    if value.startswith("'"):
        chars, index = [], 1
        while index < len(value):
            if value[index] == "'":
                if index+1 < len(value) and value[index+1] == "'":
                    chars.append("'")
                    index += 2
                    continue
                tail = value[index+1:].lstrip(' \t')
                if tail and not tail.startswith('#'):
                    raise ValueError('unexpected trailing text')
                return ''.join(chars)
            chars.append(value[index])
            index += 1
        raise ValueError('unterminated single-quoted scalar')
    plain = re.split(r'[ \t]+#', value, maxsplit=1)[0].rstrip(' \t')
    if not plain or plain in ('null', '~', 'true', 'false'):
        raise ValueError('empty or non-string scalar')
    return plain


def _parse_block_scalar(lines, start_idx, raw_with_eol, min_indent):
    trimmed = raw_with_eol.lstrip(' \t')
    if not trimmed.startswith('"'):
        return _split_inline_comment(raw_with_eol), start_idx+1
    chars, escaped = ['"'], False
    segment, pos, cur_idx = trimmed, 1, start_idx
    while True:
        if pos >= len(segment):
            raise ValueError('unterminated double-quoted scalar')
        char = segment[pos]
        if not escaped and char == '\\':
            tail = segment[pos:]
            if tail in ('\\\r\n', '\\\n', '\\'):
                cur_idx += 1
                if cur_idx >= len(lines):
                    raise ValueError('unterminated continuation')
                nxt = lines[cur_idx]
                if not nxt.strip():
                    raise ValueError('blank line after backslash continuation')
                if '\t' in nxt[:len(nxt)-len(nxt.lstrip(' \t'))]:
                    raise ValueError('tab indentation')
                indent = len(nxt)-len(nxt.lstrip(' '))
                if indent < min_indent:
                    raise ValueError('insufficient indentation')
                segment = nxt.lstrip(' ')
                pos = 0
                continue
        if not escaped and char in '\r\n':
            while chars and chars[-1] in ' \t':
                chars.pop()
            breaks = 1
            while True:
                cur_idx += 1
                if cur_idx >= len(lines):
                    raise ValueError('unterminated folded scalar')
                nxt = lines[cur_idx]
                if not nxt.strip():
                    breaks += 1
                    continue
                if '\t' in nxt[:len(nxt)-len(nxt.lstrip(' \t'))]:
                    raise ValueError('tab indentation')
                indent = len(nxt)-len(nxt.lstrip(' '))
                if indent < min_indent:
                    raise ValueError('insufficient indentation')
                chars.append(' ' if breaks == 1 else '\\n'*(breaks-1))
                segment = nxt.lstrip(' ')
                pos = 0
                break
            continue
        if escaped and char == ' ':
            chars[-1] = ' '
            pos += 1
            escaped = False
            continue
        chars.append(char)
        pos += 1
        if escaped:
            escaped = False
        elif char == '\\':
            escaped = True
        elif char == '"':
            tail = segment[pos:].rstrip('\r\n').lstrip(' \t')
            if tail and not tail.startswith('#'):
                raise ValueError('unexpected trailing text')
            value = json.loads(''.join(chars))
            if not isinstance(value, str):
                raise ValueError('non-string scalar')
            return value, cur_idx+1


def _parse_block_insert(text, match_start, after_header):
    tail = text[after_header:]
    block_lines = []
    for line in tail.splitlines(keepends=True):
        if line.strip() and line[0] not in ' \t':
            break
        block_lines.append(line)
    while block_lines and not block_lines[-1].strip():
        block_lines.pop()
    if not block_lines:
        return None
    end_offset = after_header+sum(len(line) for line in block_lines)

    def _indent_ok(line):
        lead = line[:len(line)-len(line.lstrip(' \t'))]
        return '\t' not in lead, len(lead)

    idx = 0
    while idx < len(block_lines):
        line = block_lines[idx]
        if not line.strip():
            idx += 1
            continue
        ok, _ = _indent_ok(line)
        if not ok:
            return None
        if line.lstrip(' ').startswith('#'):
            idx += 1
            continue
        break
    if idx >= len(block_lines):
        return None

    first = re.match(r'^( +-[ \t]+)([A-Za-z_][A-Za-z0-9_]*):(.*)$', block_lines[idx], re.DOTALL)
    if not first:
        return None
    key_indent = len(first.group(1))
    plugin, pending_key, pending_rest = {}, first.group(2), first.group(3)

    try:
        while True:
            if pending_key in plugin or pending_key not in ('id', 'name', 'config'):
                return None
            if pending_key in ('id', 'name'):
                val, idx = _parse_block_scalar(block_lines, idx, pending_rest, key_indent+1)
                if not val:
                    return None
                plugin[pending_key] = val
            else:
                stripped_rest = pending_rest.rstrip('\r\n').strip()
                if stripped_rest and not stripped_rest.startswith('#'):
                    return None
                idx += 1
                cfg, cfg_indent = {}, None
                while idx < len(block_lines):
                    cline = block_lines[idx]
                    if not cline.strip():
                        idx += 1
                        continue
                    ok, cindent = _indent_ok(cline)
                    if not ok:
                        return None
                    cbody = cline[cindent:]
                    if cbody.startswith('#'):
                        idx += 1
                        continue
                    if cindent <= key_indent:
                        break
                    if cfg_indent is None:
                        cfg_indent = cindent
                    elif cindent != cfg_indent:
                        return None
                    cm = re.match(r'^([A-Za-z_][A-Za-z0-9_]*):(.*)$', cbody, re.DOTALL)
                    if not cm or cm.group(1) != 'configPath' or 'configPath' in cfg:
                        return None
                    cval, idx = _parse_block_scalar(block_lines, idx, cm.group(2), cfg_indent+1)
                    if not cval:
                        return None
                    cfg['configPath'] = cval
                if set(cfg) != {'configPath'}:
                    return None
                plugin['config'] = cfg

            while idx < len(block_lines):
                nline = block_lines[idx]
                if not nline.strip():
                    idx += 1
                    continue
                ok, nindent = _indent_ok(nline)
                if not ok:
                    return None
                if nline[nindent:].startswith('#'):
                    idx += 1
                    continue
                break
            if idx >= len(block_lines):
                break
            nline = block_lines[idx]
            _, nindent = _indent_ok(nline)
            nbody = nline[nindent:]
            if nindent != key_indent or nbody.startswith('-'):
                return None
            km = re.match(r'^([A-Za-z_][A-Za-z0-9_]*):(.*)$', nbody, re.DOTALL)
            if not km:
                return None
            pending_key, pending_rest = km.group(1), km.group(2)
    except ValueError:
        return None

    if (set(plugin) != {'id', 'name', 'config'} or plugin['id'] != 'codex-mobile-desktop'
            or not isinstance(plugin['config'], dict) or set(plugin['config']) != {'configPath'}):
        return None
    return {'insert': [plugin]}, match_start, end_offset


def insertion(text):
    """Read only our insertion block, including Harness's YAML reformatting.

    The rest of a user's patch can contain arbitrary YAML, including !!js. It
    is never parsed or executed. Unknown forms are left untouched for review.
    """
    markers = list(re.finditer(r'(?m)^'+re.escape(MARKER)+r'[ \t]*\r?$', text))
    if markers:
        if len(markers) != 1:
            raise ValueError('Harness 接入配置包含重复标记，尚未修改配置')
        marker = markers[0]
        prefix = re.match(r'\s*-\s*(?=\{)', text[marker.end():])
        if not prefix:
            raise ValueError('Harness 接入配置格式无法识别，尚未修改配置')
        entry, end = _parse_flow_object(text, marker.end()+prefix.end())
        return entry, marker.start(), end

    found = []
    for match in re.finditer(r'(?m)^-[ \t]*(?=\{)', text):
        try:
            entry, end = _parse_flow_object(text, match.end())
        except ValueError:
            continue
        if _is_our_plugin_entry(entry):
            found.append((entry, match.start(), end))
    for match in re.finditer(r'(?m)^-[ \t]+insert:[ \t]*(?:#[^\r\n]*)?\r?\n', text):
        parsed = _parse_block_insert(text, match.start(), match.end())
        if parsed is not None:
            found.append(parsed)
    if not found:
        return None
    if len(found) > 1:
        raise ValueError('Harness 接入配置包含重复标记，尚未修改配置')
    return found[0]


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate field')
        result[key] = value
    return result


def _owned_file(path, private=False):
    stat = path.stat()
    if not path.is_file() or stat.st_size > 1024*1024:
        raise ValueError('invalid connector file')
    if os.name != 'nt' and (stat.st_uid != os.getuid() or (private and stat.st_mode & 0o077)):
        raise ValueError('invalid connector owner')


def connector_identity(entry, home):
    """Validate ownership independently of source compatibility; never run code."""
    try:
        if not isinstance(entry, dict) or set(entry) != {'insert'} or len(entry['insert']) != 1:
            raise ValueError()
        plugin = entry['insert'][0]
        if set(plugin) != {'id', 'name', 'config'} or plugin['id'] != 'codex-mobile-desktop' or set(plugin['config']) != {'configPath'}:
            raise ValueError()
        uri = urlsplit(plugin['name'])
        if uri.scheme != 'file' or uri.netloc or uri.query or uri.fragment:
            raise ValueError()
        source = Path(url2pathname(uri.path))
        config = Path(plugin['config']['configPath'])
        if not source.is_absolute() or not config.is_absolute() or config.name != 'connection.json':
            raise ValueError()
        plain_path(source)
        plain_path(config)
        source, config = source.resolve(), config.resolve()
        directory = config.parent
        if source != directory/'mobile-host.mjs':
            raise ValueError()
        record = directory/'installation.json'
        for path in (source, config, record):
            plain_path(path)
            _owned_file(path, path != source)
        saved = json.loads(record.read_text('utf-8'), object_pairs_hook=_unique)
        if Path(saved['home']).resolve() != home.resolve() or json.loads(saved['line'][2:], object_pairs_hook=_unique) != entry:
            raise ValueError()
        credentials = json.loads(config.read_text('utf-8'), object_pairs_hook=_unique)
        if not isinstance(credentials, dict) or not isinstance(credentials.get('token'), str) or not credentials['token'] or credentials.get('endpoint') != str(directory/'endpoint.json'):
            raise ValueError()
        return directory, credentials, source.read_bytes()
    except (OSError, ValueError, KeyError, TypeError, IndexError) as exc:
        raise ProvenanceError('Harness 接入目录、安装记录或凭据不匹配，尚未修改配置') from exc


def verified_installation(entry, home):
    directory, credentials, content = connector_identity(entry, home)
    receipt = verify(home.resolve(), directory, entry, credentials, content)
    return directory, receipt['protocol'] != PROTOCOL or receipt['revision'] not in SUPPORTED_REVISIONS, receipt


def require_directory(entry, home):
    return verified_installation(entry, home)[:2]


def verified_directory(entry, home):
    """Non-throwing identity probe for guarded repair previews."""
    try:
        return require_directory(entry, home)
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        return None


def _mapping(text):
    """Read the scalar/mapping subset emitted by the local credential store.

    Unknown YAML features fail closed; no aliases, tags or code constructors.
    Values remain local and must never be included in an exception or response.
    """
    if text.lstrip().startswith('{'):
        return json.loads(text, object_pairs_hook=_unique)
    root = {}
    stack = [(-1, root)]
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        match = re.fullmatch(r'( *)([^:]+):(?: +(.*))?', line)
        if not match:
            raise ValueError('unsupported credential format')
        indent, key, raw = len(match[1]), match[2], match[3]
        key = _scalar(key)
        if not isinstance(key, str):
            raise ValueError('invalid credential key')
        while indent <= stack[-1][0]:
            stack.pop()
        if indent != (0 if stack[-1][0] == -1 else stack[-1][0]+2):
            raise ValueError('unsupported credential indentation')
        mapping = stack[-1][1]
        if key in mapping:
            raise ValueError('duplicate credential key')
        block = raw is None or not raw.strip()
        value = {} if block or re.fullmatch(r'\{[ \t]*\}', raw.strip()) else _scalar(raw)
        mapping[key] = value
        if block:
            stack.append((indent, value))
    return root


def _scalar(value):
    value = value.strip()
    if not value or value[0] in '&*!|>{[':
        raise ValueError('unsupported credential scalar')
    if value.startswith('"'):
        parsed = json.loads(value)
        if not isinstance(parsed, str):
            raise ValueError('invalid credential scalar')
        return parsed
    if value.startswith("'"):
        if not value.endswith("'"):
            raise ValueError('invalid credential scalar')
        return value[1:-1].replace("''", "'")
    if value in ('null', '~', 'true', 'false'):
        return {'null': None, '~': None, 'true': True, 'false': False}[value]
    if value.isdigit():
        return int(value)
    return value


def legacy_account_configured(home):
    """Match the shipped platform provider's stored grant check, without output."""
    try:
        path = home/'.credentials.yaml'
        _owned_file(path, private=True)
        document = _mapping(path.read_text('utf-8'))
        if document.get('version') != 1 or set(document)-{'version', 'refs', 'records'}:
            return False
        grant = document.get('records', {}).get('deepseek-account-platform/default', {})
        payload = grant.get('payload', {})
        return (grant.get('kind') == 'grant' and payload.get('version') == 1
                and isinstance(payload.get('token'), str) and bool(payload['token'])
                and payload.get('issuer') == 'https://platform.deepseek.com')
    except (OSError, ValueError, TypeError, AttributeError):
        return False
