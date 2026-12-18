from pathlib import Path
import subprocess
base = Path('node_modules/electron/dist/Electron.app/Contents/Frameworks')
backup = Path('framework-duplicate-copies')
for frame in base.glob('*.framework'):
    current = frame / 'Versions/Current'
    if current.is_symlink(): continue
    targets = [(current,'A')] + [(frame / p.name, 'Versions/Current/' + p.name) for p in (frame / 'Versions/A').iterdir()]
    for p,target in targets:
        subprocess.run(['diff','-qr',str(p),str(p.parent / target)],check=True)
    for p,target in targets:
        dest = backup / p.relative_to(base)
        dest.parent.mkdir(parents=True,exist_ok=True)
        if dest.exists():raise FileExistsError(str(dest))
        p.rename(dest)
        p.symlink_to(target)
        subprocess.run(['diff','-qr',str(p),str(dest)],check=True)
    print(frame.name, 'verified')
