"""Exercise SDK asset collection without building packages or publishing a release."""
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path


REPO = Path(__file__).resolve().parents[2]
CORE = "routepolicy-1.0.0-r1.apk"
LUCI = "luci-app-routepolicy-1.0.0-r1.apk"


class SigningKeyTest(unittest.TestCase):
    def test_first_release_reuse_and_missing_secret(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gh = root / "gh"
            gh.write_text("""#!/bin/sh
set -eu
case "$1 $2" in
    "secret list") if test -f saved; then echo ROUTEPOLICY_APK_SIGNING_KEY; fi ;;
    "secret set") test ! -e saved && cat > saved ;;
    "api --paginate") test "$GH_TOKEN" = read && echo "$PREVIOUS" ;;
    *) exit 1 ;;
esac
""")
            gh.chmod(0o755)
            env = dict(PATH=directory + os.pathsep + os.environ["PATH"],
                       GITHUB_REPOSITORY="fixture/repo", GH_TOKEN="bootstrap",
                       RELEASE_READ_TOKEN="read", PREVIOUS="")

            def provision(**values):
                return subprocess.run(["sh", REPO / "scripts/ci/signing-key.sh", "key"],
                                      cwd=root, env=dict(env, **values), capture_output=True, timeout=30)

            self.assertNotEqual(provision(GH_TOKEN="").returncode, 0)
            self.assertNotEqual(provision(PREVIOUS="routepolicy-installer-1.0.0-r1.apk").returncode, 0)
            self.assertFalse((root / "saved").exists())
            self.assertEqual(provision().returncode, 0)
            saved = (root / "saved").read_text()
            self.assertNotEqual(provision().returncode, 0)
            (root / "key").unlink()
            self.assertEqual(provision(GH_TOKEN="", APK_SIGNING_KEY=saved).returncode, 0)
            self.assertTrue((root / "key").read_text().strip() == saved.strip())


class InstallerStatusTest(unittest.TestCase):
    def test_latest_upload_wins_even_when_previous_worker_finishes_last(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            media = root / "media"
            media.mkdir()
            (root / "lock").touch()
            for name, command in {
                "busybox": 'exec "$@"',
                "apk": 'echo "routepolicy 0.9.0-r1"',
                "logger": 'touch reported',
            }.items():
                tool = root / name
                tool.write_text("#!/bin/sh\n" + command + "\n")
                tool.chmod(0o755)
            hook = (REPO / "scripts/installer-post.sh").read_text()
            hook = hook.replace("/tmp/luci-indexcache.", '"$FIXTURE"/luci-indexcache.')
            hook = hook.replace("/usr/share/routepolicy-installer/", '"$FIXTURE"/media/')
            hook = hook.replace("/var/run/", '"$FIXTURE"/').replace("/lib/apk/db/", '"$FIXTURE"/')
            (media / CORE).touch()
            status = root / "routepolicy-installer.status"

            def upload(script):
                (media / "install.sh").write_text(script)
                with (media / "SHA256SUMS").open("w") as output:
                    subprocess.run(["sha256sum", CORE, "install.sh"], cwd=media, stdout=output, check=True)
                subprocess.run(["sh", "-c", hook], cwd=root, check=True,
                               env=dict(os.environ, FIXTURE=directory, PATH=directory + ":" + os.environ["PATH"]))
                return root / status.read_text().splitlines()[0]

            def wait_for(condition):
                for _ in range(200):
                    if condition():
                        return
                    time.sleep(0.025)
                self.fail(status.read_text())

            first = upload('for i in $(seq 1 100); do [ -f "$FIXTURE/done" ] && exit 0; sleep 0.05; done; exit 1')
            wait_for(lambda: status.read_text().splitlines()[1] == "installing")
            second = upload("exit 1\n")
            wait_for(lambda: (second / "reported").exists())
            (root / "done").touch()
            wait_for(lambda: (first / "reported").exists())
            record = status.read_text().splitlines()
            self.assertEqual(record[1:3], ["failed", "1.0.0-r1"])
            self.assertEqual(record[4:], ["0.9.0-r1", ""])
            self.assertEqual((first / "result").read_text().strip(), "complete")
            last = upload("exit 0\n")
            wait_for(lambda: (last / "reported").exists())
            record = status.read_text().splitlines()
            self.assertEqual(record[1], "complete")
            self.assertEqual(record[4:], ["1.0.0-r1", "1.0.0-r1"])

            # Reports come only from the private descriptor. Do not infer
            # steps from the log, echo bad reports, or change the first six fields.
            for report, expected in [
                (r"pending:deps\n", ["pending", "deps"]),
                (r"rpc:landed\n", ["rpc", "landed"]),
                (r"validate:verified\n", ["validate", "verified"]),
                (r"pair-write:pair\n", ["pair-write", "pair"]),
                (r"pending:verified\n", []),
                (r"pending:none\nextra\n", []),
                (r"pending:none", []),
                (r"https://secret.example/test\n", []),
            ]:
                with self.subTest(report=report):
                    failed = upload("echo 'rpc:landed'\n"
                                    'test "$ROUTEPOLICY_INSTALL_REPORT" = 1 || exit 2\n'
                                    f"printf '{report}' >&3\nexit 1\n")
                    wait_for(lambda: (failed / "reported").exists())
                    record = status.read_text().splitlines()
                    self.assertEqual(record[:3], [str(failed), "failed", "1.0.0-r1"])
                    self.assertEqual(record[4:], ["0.9.0-r1", "", *expected])

            # Keep snapshot locking real, only hold off the package database.
            (root / "busybox").write_text('#!/bin/sh\n[ "$2" != -n ] || exit 1\nexec "$@"\n')
            (root / "sleep").write_text("#!/bin/sh\nexit 0\n")
            (root / "sleep").chmod(0o755)
            blocked = upload("touch unexpected\nexit 0\n")
            wait_for(lambda: (blocked / "reported").exists())
            self.assertFalse((blocked / "unexpected").exists())
            record = status.read_text().splitlines()
            self.assertEqual(record[1], "failed")
            self.assertEqual(record[6:], ["apk-lock", "none"])


class ReleaseAssetsTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name)
        source = root / "source tree"
        for relative in ("scripts/ci/prepare-release.sh", "scripts/ci/release-version.py",
                         "scripts/installer-post.sh", "scripts/install.sh", "routepolicy/files/usr/libexec/routepolicy/common"):
            target = source / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / relative, target)
        shutil.copytree(REPO / "scripts/installer-ui", source / "scripts/installer-ui")
        for package in ("routepolicy", "luci-app-routepolicy"):
            (source / package).mkdir(exist_ok=True)
            (source / package / "Makefile").write_text("PKG_VERSION:=1.0.0\nPKG_RELEASE:=1\n")
        self.collector = source / "scripts/ci/prepare-release.sh"
        self.sdk = root / "sdk"
        self.feed = self.sdk / "bin/packages/x86_64/routepolicy"
        self.feed.mkdir(parents=True)
        host = self.sdk / "staging_dir/host/bin"
        host.mkdir(parents=True)
        (host / "fakeroot").write_text('#!/bin/sh\nexec "$@"\n')
        # Model the SDK boundary, recording exactly what mkpkg receives.
        (host / "apk").write_text("""#!/bin/sh
set -eu
test "$1" = mkpkg
shift
while [ "$#" -gt 0 ]; do
    case "$1" in
        --files) tree=$2 ;;
        --output) out=$2 ;;
        --script) test -s "${2#*:}" ;;
        --sign-key) test -s "$2" ;;
        --info) ;;
        *) exit 1 ;;
    esac
    shift 2
done
test -s "$tree/usr/share/luci/menu.d/routepolicy-installer.json"
test -s "$tree/usr/share/rpcd/acl.d/routepolicy-installer.json"
test -s "$tree/www/luci-static/resources/view/routepolicy-installer.js"
cd "$tree/usr/share/routepolicy-installer"
sha256sum -c SHA256SUMS >/dev/null
ls -1 > "$out"
""")
        for tool in host.iterdir():
            tool.chmod(0o755)
        self.output = root / "release assets"
        for name in (CORE, LUCI):
            (self.feed / name).write_text(name, encoding="utf-8")

    def collect(self, output=None):
        return subprocess.run(["sh", self.collector, self.sdk, self.output if output is None else output],
                              env=dict(os.environ, ROUTEPOLICY_SIGN_KEY=str(self.collector)),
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
        installer = "routepolicy-installer-1.0.0-r1.apk"
        self.assertEqual({entry.name for entry in self.output.iterdir()}, {installer, "SHA256SUMS"})
        self.assertCountEqual((self.output / installer).read_text().splitlines(),
                              [CORE, LUCI, "install.sh", "install-common.sh", "SHA256SUMS"])
        subprocess.run(["sha256sum", "-c", "SHA256SUMS"], cwd=self.output, check=True)
        self.assertEqual((self.output / "SHA256SUMS").read_text()[64:], "  " + installer + "\n")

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
        for name in (CORE, LUCI):
            with self.subTest(asset=name):
                asset = self.feed / name
                asset.write_bytes(b"")
                output = self.sdk.parent / ("media-" + name)
                result = self.collect(output)
                asset.write_text(name, encoding="utf-8")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(name, result.stderr)
                self.assertFalse(output.exists())

    def test_completed_media_survives_retry(self):
        first = self.collect()
        self.assertEqual(first.returncode, 0, first.stderr)
        sentinel = self.output / "preserve"
        sentinel.write_text("keep")
        retry = self.collect()
        self.assertNotEqual(retry.returncode, 0)
        self.assertEqual(sentinel.read_text(), "keep")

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
