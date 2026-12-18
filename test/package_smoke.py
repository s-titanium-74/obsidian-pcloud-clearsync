"""Build and package an isolated synthetic-key copy without touching dist/ or publishing."""
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent.parent
RELEASE = "synthetic-release-public-id"
TEST = "synthetic-test-public-id"


class PackageSmoke(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.build.cleanup)
        cls.fixture = Path(cls.build.name)
        shutil.copytree(ROOT / "src", cls.fixture / "src")
        for name in ("manifest.json", "package.json", "styles.css"):
            shutil.copyfile(ROOT / name, cls.fixture / name)
        cls.version = json.loads((cls.fixture / "manifest.json").read_text())["version"]
        cls.env = os.environ.copy()
        for name in ("PCLOUD_APP_KEY", "PCLOUD_RELEASE_APP_KEY", "PCLOUD_TEST_APP_KEY", "GITHUB_REF"):
            cls.env.pop(name, None)
        cls.env["GIT_DIR"] = subprocess.check_output(
            ["git", "rev-parse", "--absolute-git-dir"], cwd=ROOT, text=True
        ).strip()
        subprocess.run(
            ["node", str(ROOT / "scripts/build.mjs")], cwd=cls.fixture,
            env={**cls.env, "PCLOUD_APP_KEY": RELEASE}, check=True,
        )

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.project = Path(directory.name) / "project"
        shutil.copytree(self.fixture, self.project)

    def package(self, **environment):
        result = subprocess.run(
            ["python3", str(ROOT / "scripts/package.py")], cwd=self.project,
            env={**self.env, **environment}, capture_output=True, text=True,
        )
        self.assertNotIn(RELEASE, result.stdout + result.stderr)
        self.assertNotIn(TEST, result.stdout + result.stderr)
        return result

    def tag_environment(self, **overrides):
        return {
            "GITHUB_REF": f"refs/tags/{self.version}",
            "PCLOUD_APP_KEY": RELEASE,
            "PCLOUD_RELEASE_APP_KEY": RELEASE,
            "PCLOUD_TEST_APP_KEY": TEST,
            **overrides,
        }

    def verify_artifacts(self):
        dist = self.project / "dist"
        archives = list(dist.glob("*.zip"))
        self.assertEqual(len(archives), 1)
        archive = archives[0]
        with ZipFile(archive) as zip_file:
            self.assertEqual(zip_file.namelist(), ["pcloud-clearsync/main.js", "pcloud-clearsync/manifest.json",
                                                 "pcloud-clearsync/styles.css"])
            self.assertIsNone(zip_file.testzip())
            for name in ("main.js", "manifest.json", "styles.css"):
                self.assertEqual(zip_file.read("pcloud-clearsync/" + name), (dist / name).read_bytes())
        self.assertEqual(
            archive.with_suffix(".sha256").read_text(encoding="utf-8"),
            f"{sha256(archive.read_bytes()).hexdigest()}  {archive.name}\n",
        )

    def assert_failed(self, result, message):
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertFalse(list((self.project / "dist").glob("*.zip")))

    def test_tagged_production_artifacts(self):
        self.assertEqual(self.package(**self.tag_environment()).returncode, 0)
        self.verify_artifacts()

    def test_untagged_local_package(self):
        self.assertEqual(self.package(PCLOUD_APP_KEY=RELEASE).returncode, 0)
        self.verify_artifacts()

    def test_tag_format(self):
        for tag in (f"v{self.version}", "not-a-version", "999.999.999"):
            with self.subTest(tag=tag):
                self.assert_failed(self.package(**self.tag_environment(GITHUB_REF="refs/tags/" + tag)), "bare manifest version")

    def test_key_validation(self):
        self.assert_failed(self.package(**self.tag_environment(PCLOUD_APP_KEY=TEST, PCLOUD_RELEASE_APP_KEY=TEST, PCLOUD_TEST_APP_KEY="different")), "Built public app key")
        self.assert_failed(self.package(), "public PCLOUD_APP_KEY")
        self.assert_failed(self.package(**self.tag_environment(PCLOUD_RELEASE_APP_KEY="")), "PCLOUD_RELEASE_APP_KEY")
        self.assert_failed(self.package(**self.tag_environment(PCLOUD_RELEASE_APP_KEY=TEST)), "PCLOUD_RELEASE_APP_KEY")
        self.assert_failed(self.package(**self.tag_environment(PCLOUD_TEST_APP_KEY=RELEASE)), "test app key")
        self.assert_failed(self.package(**self.tag_environment(PCLOUD_APP_KEY=TEST, PCLOUD_RELEASE_APP_KEY=TEST,
                                                              PCLOUD_TEST_APP_KEY="")), "test app key")

    def test_version_mismatch(self):
        package = self.project / "package.json"
        document = json.loads(package.read_text())
        document["version"] = "999.999.999"
        package.write_text(json.dumps(document))
        self.assert_failed(self.package(**self.tag_environment()), "Manifest and package versions")

    def test_stale_built_manifest(self):
        manifest = self.project / "dist/manifest.json"
        document = json.loads(manifest.read_text())
        document["version"] = "999.999.999"
        manifest.write_text(json.dumps(document))
        self.assert_failed(self.package(**self.tag_environment()), "Built manifest does not match")

    def test_stale_built_styles(self):
        (self.project / "dist/styles.css").write_text("/* stale stylesheet */")
        self.assert_failed(self.package(**self.tag_environment()), "Built styles do not match")


if __name__ == "__main__":
    unittest.main()
