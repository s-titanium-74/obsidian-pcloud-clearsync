"""Package the installable plugin files and a source/checksum record."""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
from zipfile import ZipFile, ZipInfo


def read_manifest(path):
    return json.loads(path.read_text(encoding="utf-8"))


dist = Path("dist")
manifest = read_manifest(Path("manifest.json"))
built_manifest = read_manifest(dist / "manifest.json")
package = read_manifest(Path("package.json"))
version = manifest.get("version", "")
if (not isinstance(version, str)
        or not re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", version)
        or version != package.get("version")):
    raise SystemExit("Manifest and package versions must be the same bare x.y.z version")
if built_manifest != manifest:
    raise SystemExit("Built manifest does not match the source manifest")
if (dist / "styles.css").read_bytes() != Path("styles.css").read_bytes():
    raise SystemExit("Built styles do not match the source styles")
plugin_id = manifest.get("id", "")
if not isinstance(plugin_id, str) or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", plugin_id):
    raise SystemExit("Invalid plugin ID")

tag = os.environ.get("GITHUB_REF", "")
key = os.environ.get("PCLOUD_APP_KEY", "")
if tag.startswith("refs/tags/"):
    if tag != f"refs/tags/{version}":
        raise SystemExit("Tag must be the bare manifest version")
    release_key = os.environ.get("PCLOUD_RELEASE_APP_KEY", "")
    if not release_key or release_key != key:
        raise SystemExit("Tagged builds require the explicit public PCLOUD_RELEASE_APP_KEY")
    if not os.environ.get("PCLOUD_TEST_APP_KEY"):
        raise SystemExit("Tagged builds require a test app key for comparison")
    if release_key == os.environ.get("PCLOUD_TEST_APP_KEY"):
        raise SystemExit("Tagged builds cannot use the configured test app key")
if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", key):
    raise SystemExit("Build with the public PCLOUD_APP_KEY before packaging")
bundle = (dist / "main.js").read_text(encoding="utf-8")
# The pinned esbuild version emits APP_KEY as a variable populated directly by
# its compile-time define. Match that assignment, avoiding incidental strings.
assignment = r'^\s*(?:var|const|let) APP_KEY\s*=\s*(?:true\s*\?\s*)?' + re.escape(json.dumps(key))
if not re.search(assignment + r'(?:\s*:\s*"")?\s*;', bundle, re.MULTILINE):
    raise SystemExit("Built public app key does not match the configured packaging key")

commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
artifact = dist / f"{plugin_id}-{version}-{commit[:8]}.zip"
with ZipFile(artifact, "w") as archive:
    for name in ("main.js", "manifest.json", "styles.css"):
        entry = ZipInfo(f"{plugin_id}/{name}")
        entry.external_attr = 0o100644 << 16
        archive.writestr(entry, (dist / name).read_bytes())
with ZipFile(artifact) as archive:
    if archive.testzip() is not None:
        raise SystemExit("Package integrity check failed")
digest = sha256(artifact.read_bytes()).hexdigest()
artifact.with_suffix(".sha256").write_text(f"{digest}  {artifact.name}\n", encoding="utf-8")
print(f"{artifact} built from {commit}")
