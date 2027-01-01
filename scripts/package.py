"""Build a reproducible Chrome Web Store ZIP from runtime files only."""
import hashlib
import json
import re
import struct
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
manifest = json.loads((root/'manifest.json').read_text())
version = manifest['version']
assert manifest['manifest_version'] == 3 and re.fullmatch(r'\d+(\.\d+){0,3}',version)
out = root/'release'/version
out.mkdir(parents=True,exist_ok=True)
archive = out/f"TabSub-{version}.zip"
files = {'manifest.json', *manifest['icons'].values()}
for file in (root/'src').rglob('*'):
    if file.suffix in {'.js','.css','.html'} and file.is_file():
        files.add(file.relative_to(root).as_posix())
for name in files:
    file = root/name
    assert file.resolve()==file and file.is_file(),name
    if name.endswith(('.js','.html','.css')):
        text = file.read_text()
        assert not re.search(r'/Users/|\bsk-[A-Za-z0-9_-]{20,}',text), name
        refs = re.findall(r"""(?:from\s+|(?:src|href)=)["'](\.{1,2}/[^"']+)["']""",text)
        for ref in refs:
            assert (file.parent/ref).resolve().relative_to(root).as_posix() in files,(name,ref)
assert {manifest['side_panel']['default_path'],manifest['background']['service_worker'],
        'src/content/playback.js','src/content/overlay.js','src/offscreen/offscreen.html',
        'src/audio/pcm-worklet.js'} <= files
for size,icon in manifest['icons'].items():
    assert struct.unpack('>II',(root/icon).read_bytes()[16:24]) == (int(size),int(size))
with ZipFile(archive,'w') as z:
    for name in sorted(files):
        entry=ZipInfo(name)
        entry.create_system=3
        entry.external_attr=0o100644 << 16
        z.writestr(entry,(root/name).read_bytes(),compress_type=ZIP_DEFLATED,compresslevel=9)
with ZipFile(archive) as z:
    assert z.testzip() is None and set(z.namelist())==files
    assert all(z.read(name)==(root/name).read_bytes() for name in files)
digest=hashlib.sha256(archive.read_bytes()).hexdigest()
(out/'SHA256SUMS.txt').write_text(f'{digest}  {archive.name}\n')
print(archive,len(files),archive.stat().st_size,digest)
