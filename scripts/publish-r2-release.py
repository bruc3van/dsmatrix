import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import quote, urlsplit

DESKTOP_SUFFIXES = (
    'mac-arm64.dmg',
    'mac-x64.dmg',
    'win-x64.exe',
    'linux-amd64.deb',
    'linux-x86_64.AppImage',
)
SERVER_ARCH_SPECS = (
    ('amd64', 'linux/amd64'),
    ('arm64', 'linux/arm64'),
)
PUBLIC_BASE_URL = 'https://downloads.dsmatrix.app'
SHA256_RE = re.compile(r'^[0-9a-f]{64}$')
KEY_PATTERNS = {
    'desktop': re.compile(r'^desktop/(v(\d+\.\d+\.\d+))/([0-9a-f]{16})/.+$'),
    'server': re.compile(r'^server/(console-v(\d+\.\d+\.\d+))/([0-9a-f]{16})/.+$'),
}
URL_PATH_PATTERNS = {
    'desktop': re.compile(r'^/desktop/(v(\d+\.\d+\.\d+))/([0-9a-f]{16})/.+$'),
    'server': re.compile(r'^/server/(console-v(\d+\.\d+\.\d+))/([0-9a-f]{16})/.+$'),
}


def numeric(version):
    return tuple(map(int, version.split('.')))


def parse_sha256sums(text):
    checks = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(maxsplit=1)
        if len(parts) != 2:
            raise SystemExit(f'Invalid checksum line: {raw_line}')
        checksum, raw_name = parts
        digest_hex = checksum.lower()
        if not SHA256_RE.fullmatch(digest_hex):
            raise SystemExit(f'Invalid SHA-256 digest in line: {raw_line}')
        name = raw_name.strip().removeprefix('*').removeprefix('./')
        if not name:
            raise SystemExit(f'Missing filename in checksum line: {raw_line}')
        checks[name] = digest_hex
    return checks


def parse_release_key(kind, key):
    match = KEY_PATTERNS[kind].fullmatch(key)
    if not match:
        return None
    return match[1], numeric(match[2]), match[3]


def extract_active_ref(kind, manifest):
    for candidate in (manifest.get('checksumsUrl'), manifest.get('url')):
        if not isinstance(candidate, str) or not candidate:
            continue
        match = URL_PATH_PATTERNS[kind].fullmatch(urlsplit(candidate).path)
        if match:
            return match[1], match[3]
    return None


def select_keys_to_delete(kind, objects, target_tag, target_rev, current_active=None, keep_versions=2, protect_target=True):
    by_version = {}
    for entry in objects:
        key = entry['Key']
        parsed = parse_release_key(kind, key)
        if parsed is None:
            continue
        tag, ver_tuple, rev = parsed
        bucket_entry = by_version.setdefault(ver_tuple, {'tag': tag, 'revs': {}})
        rev_entry = bucket_entry['revs'].setdefault(rev, {'keys': [], 'last_modified': ''})
        rev_entry['keys'].append(key)
        modified = str(entry.get('LastModified') or '')
        if modified > rev_entry['last_modified']:
            rev_entry['last_modified'] = modified

    all_versions = set(by_version)
    target_ver = parse_tag_version(kind, target_tag)
    if protect_target and target_ver is not None:
        all_versions.add(target_ver)
    retained_versions = set(sorted(all_versions, reverse=True)[:keep_versions])

    active_ver = None
    active_rev = None
    if current_active is not None:
        active_ver = parse_tag_version(kind, current_active[0])
        active_rev = current_active[1]
        if active_ver is not None:
            retained_versions.add(active_ver)

    to_delete = []
    for ver_tuple, info in by_version.items():
        revs = info['revs']
        if ver_tuple not in retained_versions:
            for rev_info in revs.values():
                to_delete.extend(rev_info['keys'])
            continue
        keep_revs = set()
        if protect_target and ver_tuple == target_ver and target_rev in revs:
            keep_revs.add(target_rev)
        if active_ver is not None and ver_tuple == active_ver and active_rev in revs:
            keep_revs.add(active_rev)
        if not keep_revs and not (protect_target and ver_tuple == target_ver) and revs:
            newest_rev = max(revs.items(), key=lambda item: (item[1]['last_modified'], item[0]))[0]
            keep_revs.add(newest_rev)
        for rev, rev_info in revs.items():
            if rev not in keep_revs:
                to_delete.extend(rev_info['keys'])
    return sorted(to_delete)


def parse_tag_version(kind, tag):
    expected_prefix = 'v' if kind == 'desktop' else 'console-v'
    if not tag.startswith(expected_prefix):
        return None
    raw = tag[len(expected_prefix):]
    if not re.fullmatch(r'\d+\.\d+\.\d+', raw):
        return None
    return numeric(raw)


def s3(endpoint, *args):
    return subprocess.check_output(['aws', '--endpoint-url', endpoint, '--region', 'auto', *args], text=True)


def digest(stream):
    return hashlib.file_digest(stream, 'sha256').hexdigest()


def object_bytes(path):
    with path.open('rb') as stream:
        return digest(stream)


def upload(endpoint, bucket, path, key, cache):
    options = ['--cache-control', cache, '--only-show-errors']
    if path.suffix == '.json':
        options += ['--content-type', 'application/json']
    s3(endpoint, 's3', 'cp', str(path), f's3://{bucket}/{key}', *options)


def verify(key, expected):
    with subprocess.Popen(['curl', '-fsS', '--max-time', '240', f'{PUBLIC_BASE_URL}/{key}'], stdout=subprocess.PIPE) as response:
        actual = digest(response.stdout)
        if response.wait() or actual != expected:
            raise RuntimeError(f'Download verification failed for {key}')
    print(f'Verified {key}', flush=True)


def list_objects(endpoint, bucket, prefix):
    items = []
    token = None
    while True:
        args = ['s3api', 'list-objects-v2', '--bucket', bucket, '--prefix', prefix]
        if token:
            args += ['--continuation-token', token]
        result = json.loads(s3(endpoint, *args))
        items.extend(result.get('Contents', []))
        if not result.get('IsTruncated'):
            break
        token = result.get('NextContinuationToken')
        if not token:
            break
    return items


def read_remote_manifest(endpoint, bucket, root_key):
    raw = s3(endpoint, 's3', 'cp', f's3://{bucket}/{root_key}', '-', '--only-show-errors')
    return json.loads(raw)


def delete_keys(endpoint, bucket, keys):
    for key in keys:
        s3(endpoint, 's3api', 'delete-object', '--bucket', bucket, '--key', key)


def prepare_server_release(version, assets):
    found = {}
    checks = {}
    files = []
    sum_lines = []
    for arch, platform in SERVER_ARCH_SPECS:
        package = f'DSMatrix-Server-{version}-linux-{arch}-offline.tar.gz'
        pkg_path = assets / package
        if not pkg_path.is_file():
            continue
        pkg_sha = object_bytes(pkg_path)
        checksum = assets / f'{package}.sha256'
        checksum.write_text(f'{pkg_sha}  {package}\n')
        found[arch] = {'package': package, 'platform': platform, 'sha256': pkg_sha}
        checks[package] = pkg_sha
        files.extend([package, checksum.name])
        sum_lines.append(f'{pkg_sha}  {package}\n')

    if 'amd64' not in found:
        raise SystemExit(f'Missing required server archive: DSMatrix-Server-{version}-linux-amd64-offline.tar.gz')

    checksums_all = assets / 'SHA256SUMS.txt'
    checksums_all.write_text(''.join(sum_lines))
    revision = object_bytes(checksums_all)
    files.append(checksums_all.name)

    primary = found['amd64']
    feed = {
        'version': version,
        'platform': primary['platform'],
        'sha256': primary['sha256'],
        'platforms': {
            f'linux-{arch}': {
                'platform': entry['platform'],
                'filename': entry['package'],
                'sha256': entry['sha256'],
            }
            for arch, entry in found.items()
        },
    }
    return revision, files, checks, feed


def populate_server_feed_urls(feed, prefix):
    platforms = feed.get('platforms') or {}
    for entry in platforms.values():
        package = entry['filename']
        entry['url'] = f'{PUBLIC_BASE_URL}/{prefix}/{quote(package)}'
        entry['checksumsUrl'] = entry['url'] + '.sha256'
    primary = platforms.get('linux-amd64')
    if primary is not None:
        feed['url'] = primary['url']
        feed['checksumsUrl'] = primary['checksumsUrl']
    feed['sha256sumsUrl'] = f'{PUBLIC_BASE_URL}/{prefix}/SHA256SUMS.txt'
    return feed


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    kind, tag, directory = args
    match = re.fullmatch(r'(v|console-v)(\d+\.\d+\.\d+)', tag)
    if not match or {'v': 'desktop', 'console-v': 'server'}[match[1]] != kind:
        raise SystemExit('Expected a stable release tag for the selected channel')
    version = match[2]
    assets = Path(directory)
    bucket = os.environ['R2_BUCKET']
    endpoint = os.environ['R2_ENDPOINT']

    if kind == 'desktop':
        checksums = assets / 'SHA256SUMS.txt'
        expected_names = {f'dsmatrix-{version}-{suffix}' for suffix in DESKTOP_SUFFIXES}
        checks = parse_sha256sums(checksums.read_text())
        if set(checks) != expected_names:
            raise SystemExit(f'Unexpected desktop assets in {checksums}')
        feed = json.loads((assets / 'dsmatrix-latest.json').read_text())
        if feed['version'] != version or len(feed['platforms']) != len(expected_names):
            raise SystemExit('Incorrect desktop update feed version or platform list')
        feed_names = {
            Path(urlsplit(entry['url']).path).name: str(entry['sha256']).strip().lower()
            for entry in feed['platforms'].values()
        }
        if feed_names != checks:
            raise SystemExit('Update feed and release checksums differ')
        revision = object_bytes(checksums)
        files = sorted(expected_names) + [checksums.name]
    else:
        revision, files, checks, feed = prepare_server_release(version, assets)

    rev_prefix = revision[:16]
    prefix = f'{kind}/{tag}/{rev_prefix}'
    marker = 'dsmatrix-latest.json' if kind == 'desktop' else 'latest.json'
    root_key = f'{kind}/{marker}'
    for name in files:
        if not (assets / name).is_file() or (name in checks and object_bytes(assets / name) != checks[name]):
            raise SystemExit(f'Invalid release file: {name}')

    if kind == 'desktop':
        for entry in feed['platforms'].values():
            name = Path(urlsplit(entry['url']).path).name
            entry['url'] = f'{PUBLIC_BASE_URL}/{prefix}/{quote(name)}'
        feed['checksumsUrl'] = f'{PUBLIC_BASE_URL}/{prefix}/SHA256SUMS.txt'
    else:
        populate_server_feed_urls(feed, prefix)

    release_feed = assets / f'r2-{marker}'
    release_feed.write_text(json.dumps(feed, ensure_ascii=False) + '\n')

    objects = list_objects(endpoint, bucket, f'{kind}/')
    existing_keys = {entry['Key'] for entry in objects}
    current_version = None
    current_active = None
    if root_key in existing_keys:
        current_manifest = read_remote_manifest(endpoint, bucket, root_key)
        current_version = str(current_manifest['version'])
        current_active = extract_active_ref(kind, current_manifest)

    pre_delete = select_keys_to_delete(kind, objects, tag, rev_prefix, current_active=current_active)
    if pre_delete:
        delete_keys(endpoint, bucket, pre_delete)
        objects = list_objects(endpoint, bucket, f'{kind}/')

    existing = {entry['Key']: entry['Size'] for entry in objects}
    planned_uploads = [(assets / name, f'{prefix}/{quote(name)}') for name in files]
    if kind == 'desktop':
        planned_uploads.append((release_feed, f'{prefix}/{marker}'))
    new_size = sum(path.stat().st_size for path, key in planned_uploads if key not in existing)
    if current_version is None or numeric(current_version) <= numeric(version):
        new_size += max(0, release_feed.stat().st_size - existing.get(root_key, 0))
    budget = 7_000_000_000 if kind == 'desktop' else 2_500_000_000
    if sum(existing.values()) + new_size > budget:
        raise SystemExit(f'{kind} publishing would exceed its {budget}-byte storage budget')

    for name in files:
        key = f'{prefix}/{quote(name)}'
        if key not in existing:
            upload(endpoint, bucket, assets / name, key, 'public,max-age=3600,immutable')
        verify(key, checks[name] if name in checks else object_bytes(assets / name))

    if kind == 'desktop':
        upload(endpoint, bucket, release_feed, f'{prefix}/{marker}', 'public,max-age=3600')
        verify(f'{prefix}/{marker}', object_bytes(release_feed))

    if current_version is not None and numeric(current_version) > numeric(version):
        print(f'{kind} {current_version} remains current; skipped promotion of {version}')
        final_active = current_active
        protect_target = False
    else:
        upload(endpoint, bucket, release_feed, root_key, 'no-store')
        verify(root_key, object_bytes(release_feed))
        final_active = (tag, rev_prefix)
        protect_target = True

    post_objects = list_objects(endpoint, bucket, f'{kind}/')
    post_delete = select_keys_to_delete(
        kind,
        post_objects,
        tag,
        rev_prefix,
        current_active=final_active,
        protect_target=protect_target,
    )
    if post_delete:
        delete_keys(endpoint, bucket, post_delete)
    print(f'{kind} {version}: {PUBLIC_BASE_URL}/{root_key}')


if __name__ == '__main__':
    main()
