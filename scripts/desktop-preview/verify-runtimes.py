"""Check every copy of each bundled third-party executable after signing."""
from hashlib import sha256
from pathlib import Path
import sys

manifest = Path(__file__).with_name("runtimes.sha256")
expected = {}
for line in manifest.read_text().splitlines():
    checksum, source = line.split(maxsplit=1)
    expected[Path(source).name] = checksum

if set(expected) != {"claude", "codex", "rg", "zsh"}:
    raise SystemExit("Incomplete runtime manifest")

found = set()
for file in Path(sys.argv[1]).resolve(strict=True).rglob("*"):
    if file.name not in expected or not file.is_file():
        continue
    digest = sha256()
    with file.open("rb") as binary:
        for chunk in iter(lambda: binary.read(1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected[file.name]:
        raise SystemExit(f"Runtime changed during packaging: {file}")
    found.add(file.name)

if found != set(expected):
    raise SystemExit(f"Missing runtimes: {sorted(set(expected) - found)}")
print("Verified packaged executables", sorted(found))
