"""Package the two installable plugin files and a source/checksum record."""
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
from zipfile import ZipFile, ZipInfo

dist = Path("dist")
manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
version = manifest["version"]
tag = os.environ.get("GITHUB_REF", "")
if tag.startswith("refs/tags/") and tag != f"refs/tags/v{version}":
    raise SystemExit("Tag does not match the manifest version")
key = os.environ.get("PCLOUD_APP_KEY")
if not key or json.dumps(key) not in (dist / "main.js").read_text(encoding="utf-8"):
    raise SystemExit("Build with the public PCLOUD_APP_KEY before packaging")
commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
artifact = dist / f'{manifest["id"]}-{version}-{commit[:8]}.zip'
with ZipFile(artifact, "w") as archive:
    for name in ("main.js", "manifest.json"):
        entry = ZipInfo(f'{manifest["id"]}/{name}')
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, (dist / name).read_bytes())
with ZipFile(artifact) as archive:
    if archive.testzip() is not None:
        raise SystemExit("Package integrity check failed")
digest = sha256(artifact.read_bytes()).hexdigest()
artifact.with_suffix(".sha256").write_text(f"{digest}  {artifact.name}\n", encoding="utf-8")
print(f"{artifact} built from {commit}")
