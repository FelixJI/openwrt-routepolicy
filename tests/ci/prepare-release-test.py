"""Exercise SDK asset collection without building packages or publishing a release."""
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path


REPO = Path(__file__).resolve().parents[2]
CORE = "routepolicy-1.0.0-r1.apk"
LUCI = "luci-app-routepolicy-1.0.0-r1.apk"


class ReleaseAssetsTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        source = root / "source tree"
        for relative in ("scripts/ci/prepare-release.sh", "scripts/ci/release-version.py",
                         "scripts/install.sh", "routepolicy/files/usr/libexec/routepolicy/common"):
            target = source / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / relative, target)
        for package in ("routepolicy", "luci-app-routepolicy"):
            (source / package).mkdir(exist_ok=True)
            (source / package / "Makefile").write_text("PKG_VERSION:=1.0.0\nPKG_RELEASE:=1\n")
        self.collector = source / "scripts/ci/prepare-release.sh"
        self.sdk = root / "sdk"
        self.feed = self.sdk / "bin/packages/x86_64/routepolicy"
        self.feed.mkdir(parents=True)
        self.output = root / "release assets"
        for name in (CORE, LUCI, "packages.adb", "index.json"):
            (self.feed / name).write_text(name, encoding="utf-8")

    def collect(self, output=None):
        return subprocess.run(["sh", self.collector, self.sdk, self.output if output is None else output],
                              capture_output=True, text=True, timeout=10)

    def test_fresh_media(self):
        self.output.mkdir()
        extra_feed = self.feed.parent / "base"
        extra_feed.mkdir()
        (extra_feed / "packages.adb").write_text("base index", encoding="utf-8")
        for ignored in ("routepolicy_legacy.apk", "Packages"):
            (extra_feed / ignored).touch()
        result = self.collect()
        self.assertEqual(result.returncode, 0, result.stderr)
        expected = {
            CORE, LUCI, "routepolicy-packages.adb", "routepolicy-index.json", "base-packages.adb",
            "install.sh", "install-common.sh", "INSTALL.txt", "BUILD-INFO.txt",
        }
        bundle = "routepolicy-1.0.0-r1-openwrt-25.12-x86_64.tar.gz"
        media = expected | {"SHA256SUMS"}
        self.assertEqual({entry.name for entry in self.output.iterdir()}, media | {bundle})
        unpacked = self.sdk.parent / "unpacked"
        unpacked.mkdir()
        with tarfile.open(self.output / bundle, "r:gz") as archive:
            self.assertCountEqual(archive.getnames(), media)
            self.assertTrue(all(entry.isfile() for entry in archive))
        subprocess.run(["tar", "-xzf", self.output / bundle], cwd=unpacked, check=True)
        subprocess.run(["sha256sum", "-c", "SHA256SUMS"], cwd=unpacked, check=True,
                       stdout=subprocess.DEVNULL)
        names = [line.split("  ", 1)[1] for line in (self.output / "SHA256SUMS").read_text().splitlines()]
        self.assertCountEqual(names, expected)
        self.assertEqual((self.output / "base-packages.adb").read_text(), "base index")

    def test_stale_output_cannot_supply_missing_package(self):
        self.output.mkdir()
        (self.feed / CORE).rename(self.output / CORE)
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual([entry.name for entry in self.output.iterdir()], [CORE])

    def test_package_versions_must_match(self):
        (self.feed / LUCI).rename(self.feed / "luci-app-routepolicy-1.0.1-r1.apk")
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.output.exists())

    def test_matching_pair_from_another_build_is_rejected(self):
        for version in ("0.9.9-r1", "1.0.0-r2"):
            with self.subTest(version=version):
                stale_core = self.feed / f"routepolicy-{version}.apk"
                stale_luci = self.feed / f"luci-app-routepolicy-{version}.apk"
                (self.feed / CORE).rename(stale_core)
                (self.feed / LUCI).rename(stale_luci)
                output = self.sdk.parent / ("media-" + version)
                result = self.collect(output)
                stale_core.rename(self.feed / CORE)
                stale_luci.rename(self.feed / LUCI)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(version, result.stderr)
                self.assertIn("1.0.0-r1", result.stderr)
                self.assertFalse(output.exists())

    def test_empty_sdk_assets_are_not_published(self):
        for name in (CORE, LUCI, "packages.adb", "index.json"):
            with self.subTest(asset=name):
                asset = self.feed / name
                asset.write_bytes(b"")
                output = self.sdk.parent / ("media-" + name)
                result = self.collect(output)
                asset.write_text(name, encoding="utf-8")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(name, result.stderr)
                self.assertFalse(output.exists())

    def test_feed_name_must_fit_installer_manifest(self):
        self.feed.rename(self.feed.parent / ".old-feed")
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.output.exists())

    def test_completed_media_survives_retry(self):
        first = self.collect()
        self.assertEqual(first.returncode, 0, first.stderr)
        (self.feed / CORE).write_text("replacement build", encoding="utf-8")
        retry = self.collect()
        self.assertNotEqual(retry.returncode, 0)
        self.assertEqual((self.output / CORE).read_text(), CORE)

    def test_same_name_in_two_feeds(self):
        extra_feed = self.feed.parent / "other"
        extra_feed.mkdir()
        (extra_feed / CORE).write_text("other build", encoding="utf-8")
        result = self.collect()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(CORE, result.stderr)
        self.assertFalse((self.output / "SHA256SUMS").exists())


if __name__ == "__main__":
    unittest.main()
