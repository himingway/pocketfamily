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


release_order = load_module("release_order", "check-release-order.py")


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

    def test_supported_prerelease_space_is_injective_and_ordered(self):
        variants = [f"v0.1.2-{name}.{n}" for name, count in (("alpha", 30), ("beta", 30), ("rc", 29))
                    for n in range(count)] + ["v0.1.2"]
        codes = [int(parse_ver.parse_release_tag(v, self.SHA)["version_code"]) for v in variants]
        self.assertEqual(codes, sorted(set(codes)))
        self.assertEqual((codes[0], codes[-1]), (10210, 10299))
        self.assertEqual(parse_ver.parse_release_tag("v0.1.1", self.SHA)["version_code"], "10199")

    def test_rejects_aliases_overflow_and_unsupported_prerelease(self):
        for suffix in ("alpha", "alpha.30", "beta.030", "beta.30", "rc.29", "rc.999999",
                       "preview.1", "alpha.1.extra", "RC.1", "alpha.01", "rc.1+meta", "rc.1\n"):
            with self.subTest(suffix=suffix), self.assertRaises(ValueError):
                parse_ver.parse_release_tag("v0.1.2-" + suffix, self.SHA)

    def test_stable_order_guard_numeric_not_lexical_or_prerelease(self):
        release_order.check_order("v0.10.0", ["v0.9.99", "0.10", "v0.10.0", "latest", "v0.11.0-rc.1"])
        for newer in ("v0.1.10", "0.1.10", "v1.0.0"):
            with self.subTest(newer=newer), self.assertRaises(ValueError):
                release_order.check_order("v0.1.2", [newer])
        release_order.check_order("v0.1.2-rc.1", ["v1.0.0"])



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
            "if [[ \"$2\" == --print-certs ]]; then printf 'Signer #1 certificate SHA-256 digest: %s\\n' \"${MOCK_SIGNER_DIGEST:-none}\"; fi\n"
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

    def test_official_apk_requires_matching_manifest_and_one_known_signer(self):
        self.make_apk("AndroidManifest.xml", "classes.dex")
        env = {"PF_VERSION_NAME": "0.2.0", "PF_VERSION_CODE": "20099",
               "MOCK_SIGNER_DIGEST": "8c205c7c9d7ef806bbc62103b850ff6dac5449066307378ca8d2014b87e93fe5"}
        self.assertEqual(self.run_verify("--release-signed", env).returncode, 0)
        for change in ({"PF_VERSION_CODE": ""}, {"PF_VERSION_CODE": "20199"}, {"PF_VERSION_NAME": "0.1.2"},
                       {"MOCK_SIGNER_DIGEST": "b" * 64}, {"MOCK_SIGNER_EXIT": "1"},
                       {"MOCK_ANALYZER_EXIT": "1"}, {"MOCK_SIGNER_DIGEST": env["MOCK_SIGNER_DIGEST"] +
                        "\nSigner #2 certificate SHA-256 digest: " + "b" * 64}):
            with self.subTest(change=change):
                self.assertNotEqual(self.run_verify("--release-signed", {**env, **change}).returncode, 0)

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


class DraftReleaseTests(unittest.TestCase):
    """Offline rehearsal: no token, signing material, repository or registry writes."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / "dist-release").mkdir()
        (self.root / ".github").mkdir()
        (self.root / ".github/scripts").symlink_to(SCRIPTS_DIR, target_is_directory=True)
        self.name = "pocketfamily-android-v0.1.2.apk"
        (self.root / "dist-release" / self.name).write_bytes(b"synthetic candidate")
        (self.root / "dist-release/SHA256SUMS.txt").write_text("synthetic manifest")
        self.gh = self.root / "gh"
        self.gh.write_text("""#!/usr/bin/env python3
import json, os, sys, shutil
from pathlib import Path
args = sys.argv[1:]
with open('events', 'a') as f: print(' '.join(args), file=f)
if args[:2] == ['api', '--paginate']: print(os.environ.get('TAGS', 'v0.1.1'))
elif args[:2] == ['release', 'view']:
    if '--jq' in args:
        if 'DRAFT' not in os.environ: sys.exit(1)
        print(os.environ['DRAFT'])
    else:
        assets = [os.environ['APK_NAME'], 'SHA256SUMS.txt']
        if 'EXTRA' in os.environ: assets.append('unexpected.txt')
        print(json.dumps({'assets': [{'name': n} for n in assets], 'isDraft': True}))
elif args[:2] == ['release', 'download']:
    out = Path(args[args.index('--dir') + 1])
    shutil.copytree('dist-release', out)
    if 'CORRUPT' in os.environ: (out / os.environ['APK_NAME']).write_bytes(b'different')
elif args[:2] in (['release', 'create'], ['release', 'upload'], ['api', '--method']): pass
else: sys.exit(2)
""")
        self.gh.chmod(0o700)
        self.git = self.root / "git"
        self.git.write_text('#!/bin/sh\ncase "$1" in fetch) exit 0;; rev-parse) echo "${REMOTE_SHA:-$GITHUB_SHA}";; *) exit 1;; esac\n')
        self.git.chmod(0o700)

    def run_stage(self, **overrides):
        env = dict(os.environ, PATH=str(self.root) + os.pathsep + os.environ["PATH"],
                   TAG="v0.1.2", GITHUB_REPOSITORY="test/example", GITHUB_SHA="a" * 40, APK_NAME=self.name)
        return subprocess.run(["bash", str(SCRIPTS_DIR / "stage-release.sh")],
                              cwd=self.root, env={**env, **overrides}, capture_output=True)

    def test_verified_draft_ready_to_promote(self):
        self.assertEqual(self.run_stage().returncode, 0)
        events = (self.root / "events").read_text()
        self.assertIn("--method POST", events)
        self.assertIn("--verify-tag --draft", events)
        self.assertIn("release download", events)

    def test_public_newer_or_mismatched_tag_refuses_writes(self):
        for case in ({"TAGS": "v0.2.0"}, {"TAGS": "v0.1.2", "DRAFT": "false"},
                     {"TAGS": "v0.1.2", "REMOTE_SHA": "b" * 40}):
            (self.root / "events").write_text("")
            with self.subTest(case=case):
                self.assertNotEqual(self.run_stage(**case).returncode, 0)
                events = (self.root / "events").read_text()
                for write in ("--method POST", "release upload", "release create"):
                    self.assertNotIn(write, events)

    def test_corrupt_or_unexpected_draft_assets_block_promotion(self):
        for key in ("CORRUPT", "EXTRA"):
            with self.subTest(key=key):
                self.assertNotEqual(self.run_stage(TAGS="v0.1.2", DRAFT="true", **{key: "1"}).returncode, 0)


class SafeGateOutputTests(unittest.TestCase):
    def test_release_gate_only_exposes_fixed_success_or_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            tool = Path(tmp) / "pnpm"
            marker = "synthetic-fixture-output-must-stay-on-runner"
            tool.write_text(f'#!/bin/sh\necho {marker} >&2\necho {marker}\nexit "$STATUS"\n')
            tool.chmod(0o700)
            for case, status in (("web-unit", "0"), ("web-e2e", "1")):
                env = dict(os.environ, RUNNER_TEMP=tmp, PATH=tmp + os.pathsep + os.environ["PATH"], STATUS=status)
                run = subprocess.run(["bash", str(SCRIPTS_DIR / "release-gate.sh"), case],
                                     env=env, capture_output=True, text=True)
                self.assertEqual(run.returncode, int(status))
                self.assertIn(case, run.stdout)
                self.assertNotIn(marker, run.stdout + run.stderr)
                self.assertEqual(list(Path(tmp).glob("pf-release-gate.*")), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
