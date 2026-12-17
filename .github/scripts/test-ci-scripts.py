"""Unit tests for CI routing, release version parsing, and APK verification scripts."""
import importlib.util
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile


SCRIPTS_DIR = Path(__file__).resolve().parent


def load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name, SCRIPTS_DIR / filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


route_ci = load_module("route_ci", "route-ci.py")
parse_ver = load_module("parse_release_version", "parse-release-version.py")


class RouteCiTests(unittest.TestCase):
    def test_docs_and_deploy_only_skip_heavy_suites(self):
        self.assertEqual(
            route_ci.classify([
                b"README.md",
                b"CHANGELOG.md",
                b"LICENSE",
                b"docs/deployment.md",
                b"deploy/docker-compose.yml",
                b"deploy/.env.example",
                b"apps/android-native/README.md",
            ]),
            (False, "none", False),
        )

    def test_android_presentation_runs_focused_only(self):
        self.assertEqual(
            route_ci.classify([
                b"apps/android-native/app/src/main/kotlin/com/pocketfamily/nativeapp/VoiceCallUi.kt",
                b"README.md",
            ]),
            (False, "focused", False),
        )

    def test_android_core_change_runs_full_android(self):
        self.assertEqual(
            route_ci.classify([b"apps/android-native/app/build.gradle"]),
            (False, "full", False),
        )

    def test_server_and_shared_trigger_all(self):
        self.assertEqual(
            route_ci.classify([b"apps/server/src/app.ts"]),
            (True, "full", True),
        )
        self.assertEqual(
            route_ci.classify([b"packages/shared/src/index.ts"]),
            (True, "full", True),
        )

    def test_web_triggers_web_and_docker(self):
        self.assertEqual(
            route_ci.classify([b"apps/web/src/App.vue"]),
            (True, "none", True),
        )

    def test_mixed_presentation_and_code_upgrades_to_full(self):
        self.assertEqual(
            route_ci.classify([
                b"apps/android-native/app/src/main/kotlin/com/pocketfamily/nativeapp/VoiceCallUi.kt",
                b"apps/web/src/App.vue",
            ]),
            (True, "full", True),
        )

    def test_dockerfile_triggers_web_and_docker(self):
        self.assertEqual(
            route_ci.classify([b"Dockerfile"]),
            (True, "none", True),
        )


class ReleaseVersionTests(unittest.TestCase):
    SHA = "a" * 40

    def test_stable_release_metadata(self):
        info = parse_ver.parse_release_tag("v0.2.0", self.SHA)
        self.assertEqual(info["tag"], "v0.2.0")
        self.assertEqual(info["version"], "0.2.0")
        self.assertEqual(info["version_code"], "20099")
        self.assertEqual(info["is_prerelease"], "false")
        self.assertEqual(
            info["docker_tags"].split(),
            ["v0.2.0", "0.2.0", "sha-" + "a" * 12, "0.2", "0", "latest"],
        )

    def test_prerelease_metadata_excludes_latest(self):
        info = parse_ver.parse_release_tag("v1.2.3-rc.2", self.SHA)
        self.assertEqual(info["version"], "1.2.3-rc.2")
        self.assertEqual(info["is_prerelease"], "true")
        self.assertEqual(
            info["docker_tags"].split(),
            ["v1.2.3-rc.2", "1.2.3-rc.2", "sha-" + "a" * 12],
        )

    def test_version_codes_increase_monotonically(self):
        tags = [
            "v0.2.0-alpha.1",
            "v0.2.0-beta.1",
            "v0.2.0-rc.1",
            "v0.2.0-rc.2",
            "v0.2.0",
            "v0.2.1",
            "v0.3.0-rc.1",
            "v0.3.0",
            "v1.0.0",
        ]
        codes = [int(parse_ver.parse_release_tag(t, self.SHA)["version_code"]) for t in tags]
        self.assertEqual(codes, sorted(codes))
        self.assertEqual(len(codes), len(set(codes)))

    def test_invalid_tags_fail(self):
        for bad in ("0.2.0", "v0.2", "v01.0.0", "v1.0.0+meta", "release-1", "v1.100.0"):
            with self.assertRaises(ValueError):
                parse_ver.parse_release_tag(bad, self.SHA)


class VerifyApkScriptTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.sdk = self.root / "sdk"
        (self.sdk / "cmdline-tools/latest/bin").mkdir(parents=True)
        (self.sdk / "build-tools/35.0.0").mkdir(parents=True)

        analyzer = self.sdk / "cmdline-tools/latest/bin/apkanalyzer"
        analyzer.write_text(
            "#!/usr/bin/env bash\n"
            "case \"$2\" in\n"
            "  application-id) printf '%s\\n' \"${MOCK_APK_ID:-com.pocketfamily.nativeapp}\" ;;\n"
            "  version-name) echo '0.2.0' ;;\n"
            "  version-code) echo '20099' ;;\n"
            "esac\n"
            "exit \"${MOCK_ANALYZER_EXIT:-0}\"\n",
            encoding="utf-8",
        )
        signer = self.sdk / "build-tools/35.0.0/apksigner"
        signer.write_text(
            "#!/usr/bin/env bash\n"
            "exit \"${MOCK_SIGNER_EXIT:-0}\"\n",
            encoding="utf-8",
        )
        for tool in (analyzer, signer):
            tool.chmod(tool.stat().st_mode | stat.S_IXUSR)

        self.apk = self.root / "app.apk"

    def tearDown(self):
        self.tmp.cleanup()

    def make_apk(self, *entries):
        with ZipFile(self.apk, "w") as zf:
            for entry in entries:
                zf.writestr(entry, b"stub")

    def run_verify(self, mode, extra_env=None):
        env = os.environ.copy()
        env["ANDROID_HOME"] = str(self.sdk)
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            ["bash", str(SCRIPTS_DIR / "verify-apk.sh"), str(self.apk), mode],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def test_accepts_valid_signed_and_unsigned_apks(self):
        self.make_apk("AndroidManifest.xml", "classes.dex")
        res_signed = self.run_verify("--signed")
        self.assertEqual(res_signed.returncode, 0, res_signed.stderr)

        res_unsigned = self.run_verify("--unsigned", {"MOCK_SIGNER_EXIT": "1"})
        self.assertEqual(res_unsigned.returncode, 0, res_unsigned.stderr)

    def test_rejects_missing_wrong_id_wrong_sign_and_fixture_resources(self):
        self.assertNotEqual(self.run_verify("--signed").returncode, 0)

        self.make_apk("AndroidManifest.xml")
        self.assertNotEqual(
            self.run_verify("--signed", {"MOCK_APK_ID": "com.pocketfamily.nativeapp.fixture"}).returncode,
            0,
        )
        self.assertNotEqual(self.run_verify("--signed", {"MOCK_SIGNER_EXIT": "1"}).returncode, 0)
        self.assertNotEqual(self.run_verify("--unsigned", {"MOCK_SIGNER_EXIT": "0"}).returncode, 0)

        self.make_apk("AndroidManifest.xml", "res/raw/pf_stack_ca.crt")
        self.assertNotEqual(self.run_verify("--signed").returncode, 0)

        self.make_apk("AndroidManifest.xml", "res/xml/PF_FIXTURE_NETWORK.xml")
        self.assertNotEqual(self.run_verify("--signed").returncode, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
