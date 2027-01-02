"""Publish a portable document and a self-hosting archive for each build."""
import hashlib
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo


def package(directory, name, sources, output, timestamp):
    root = Path(directory)
    files = sorted(path for path in root.rglob('*') if path.is_file())
    if not (root / 'worker.js').is_file() or not (root / 'runtime_bg.wasm').is_file():
        raise ValueError(f'Incomplete build in {directory}')
    if any(path.suffix == '.zip' for path in files):
        raise ValueError('Package a fresh build before copying downloads into dist')
    large = directory == 'dist'
    if (root / 'giga').exists() != large or bool(list(root.glob('models/gigaam-*.bin'))) != large:
        raise ValueError(f'Incorrect accelerator bundle in {directory}')
    if len(list(root.glob('models/en-ru-uk-*.bin'))) != 1 or len(list(root.glob('models/en-[0-9a-f]*.bin'))) != 1:
        raise ValueError(f'Missing TinyASR checkpoint in {directory}')

    html = Path('target', name + '.html')
    document = html.read_bytes()
    bundled = b'id="asset-giga/worker.js"' in document
    if bundled != large:
        raise ValueError(f'Incorrect bundled worker in {html}')
    for notice in ('LICENSE', 'NOTICE.md'):
        source = Path(notice).read_bytes()
        if (root / notice).read_bytes() != source or source not in document:
            raise ValueError(f'{notice} is missing or stale in {name}')
    shutil.copyfile(html, output / html.name)
    archive = output / (name + '.zip')
    # Ship the editable sources and exactly one site's assets. The regular
    # server command uses dist. The Lite server uses dist-lite.
    with ZipFile(archive, 'w') as z:
        for path in sources + files:
            if path.is_symlink() or not path.is_file():
                raise ValueError(f'Unexpected package input {path}')
            info = ZipInfo('instant-stt/' + path.as_posix(), timestamp)
            info.external_attr = (0o100755 if path.stat().st_mode & 0o111 else 0o100644) << 16
            info.compress_type = ZIP_STORED if path.suffix in ('.bin', '.woff2', '.opus') else ZIP_DEFLATED
            with path.open('rb') as src, z.open(info, 'w') as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)
    with ZipFile(archive) as z:
        if z.testzip():
            raise ValueError(f'Bad package {archive}')
    return [output / html.name, archive]


def main():
    output = Path('target/downloads')
    output.mkdir(parents=True, exist_ok=True)
    tracked = subprocess.check_output(['git', 'ls-files', '-z']).decode().split('\0')
    sources = [Path(f) for f in tracked if f]
    epoch = int(subprocess.check_output(['git', 'show', '-s', '--format=%ct', 'HEAD']))
    timestamp = datetime.fromtimestamp(epoch, timezone.utc).timetuple()[:6]
    downloads = package('dist-lite', 'instant-stt-lite', sources, output, timestamp)
    downloads += package('dist', 'instant-stt', sources, output, timestamp)
    with (output / 'SHA256SUMS.txt').open('w', encoding='utf-8') as report:
        for path in downloads:
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(block)
            print(digest.hexdigest(), path.name, sep='  ', file=report)
            print(path.name, path.stat().st_size)


if __name__ == '__main__':
    main()
