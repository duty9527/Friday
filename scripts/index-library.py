"""Build a private catalog for the read-only photos volume on 196."""
import json
import os
import secrets
from pathlib import Path

ROOT = Path('/mnt/photos')
CACHE = Path.home() / '.local/share/friday-library'
BLOCK = 2048


def album(image):
    # Apple ISO 9660 with Rock Ridge NM names. Keep extents for range reads.
    size = os.fstat(image.fileno()).st_size
    image.seek(16 * BLOCK)
    header = image.read(BLOCK)
    if header[:6] != b'\x01CD001' or not header[40:].startswith(b'CLOUD_PICTURE'):
        raise ValueError('Unexpected photo image')
    visited = set()

    def walk(record, prefix):
        start = int.from_bytes(record[2:6], 'little') * BLOCK
        length = int.from_bytes(record[10:14], 'little')
        if start + length > size or record[25] & 128:
            raise ValueError('Invalid or split extent')
        if not record[25] & 2:
            yield dict(path=prefix, offset=start, size=length)
            return
        if start in visited or length > 16 * 1024 ** 2:
            raise ValueError('Invalid directory')
        visited.add(start)
        image.seek(start)
        data = image.read(length)
        i = 0
        while i < length:
            if not data[i]:
                i = (i // BLOCK + 1) * BLOCK
                continue
            entry = data[i:i + data[i]]
            i += len(entry)
            raw = entry[33:33 + entry[32]]
            if raw in (b'\0', b'\1'):
                continue
            pos = (34 + len(raw)) & ~1
            while pos + 4 <= len(entry) and entry[pos+2] >= 4:
                field = entry[pos:pos + entry[pos+2]]
                if field[:2] == b'NM':
                    raw = field[5:]
                pos += len(field)
            name = raw.decode().removesuffix(';1')
            yield from walk(entry, f'{prefix}/{name}'.lstrip('/'))

    yield from walk(header[156:190], '')


def build():
    os.umask(0o077)
    CACHE.mkdir(parents=True, exist_ok=True)
    if not os.path.ismount(ROOT):
        raise RuntimeError('Mount /mnt/photos first')
    with (ROOT / 'photos.dmg').open('rb') as image:
        photos = list(album(image))
    print('Album', len(photos), sum(p['size'] for p in photos), flush=True)
    files = []
    for folder in ('wechat', 'file', 'video'):
        for base, _, names in os.walk(ROOT / folder, onerror=fail):
            for name in names:
                if name.startswith('._') or name == '.DS_Store':
                    continue
                path = Path(base) / name
                if path.is_file() and not path.is_symlink():
                    files.append(dict(path=str(path.relative_to(ROOT)), size=path.stat().st_size))
        print(folder, len(files), flush=True)
    temp = CACHE / 'catalog.tmp'
    temp.write_text(json.dumps([photos, files], ensure_ascii=False))
    temp.replace(CACHE / 'catalog.json')
    if not (CACHE / 'key').exists():
        with (CACHE / 'key').open('x') as key:
            print(secrets.token_urlsafe(24), file=key)


def fail(error):
    raise error


if __name__ == '__main__':
    build()
