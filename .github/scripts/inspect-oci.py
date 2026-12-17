"""Inspect a built multi-arch OCI archive without extracting or executing payloads."""
import hashlib
import json
import re
import sys
import tarfile


SHA = re.compile(r"sha256:([0-9a-f]{64})")
INDEX = "application/vnd.oci.image.index.v1+json"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"


def check(condition, message="Unexpected OCI archive metadata"):
    if not condition:
        raise ValueError(message)


def read_json(archive, name, expected_digest=None, expected_size=None):
    member = archive.getmember(name)
    check(member.isfile() and 0 < member.size <= 256_000, f"Invalid archive member: {name}")
    if expected_size is not None:
        check(member.size == expected_size, f"Size mismatch for {name}")
    data = archive.extractfile(member).read()
    if expected_digest is not None:
        check(hashlib.sha256(data).hexdigest() == expected_digest, f"Digest mismatch for {name}")
    value = json.loads(data)
    check(isinstance(value, dict), f"JSON object expected in {name}")
    return value


def descriptor(archive, value, media_type):
    check(value["mediaType"] == media_type, f"Expected mediaType {media_type}")
    digest = SHA.fullmatch(value["digest"])
    check(digest is not None, "Invalid sha256 digest")
    return read_json(archive, "blobs/sha256/" + digest[1], digest[1], value["size"])


def inspect(path, commit, expected_version=None):
    check(re.fullmatch(r"[0-9a-f]{40}", commit) is not None, "Full 40-char commit SHA required")
    with tarfile.open(path, "r:") as archive:
        names = [m.name for m in archive.getmembers()]
        check(len(names) == len(set(names)), "Duplicate tar entries detected")
        outer = read_json(archive, "index.json")
        check(outer["schemaVersion"] == 2 and len(outer["manifests"]) == 1, "Unexpected outer OCI index")
        head = outer["manifests"][0]
        index = descriptor(archive, head, INDEX)
        check(index["schemaVersion"] == 2 and index["mediaType"] == INDEX, "Invalid OCI image index")
        instances = {}
        for item in index["manifests"]:
            architecture = item["platform"]["architecture"]
            check(item["platform"]["os"] == "linux", "Only linux images are expected")
            check(architecture in ("amd64", "arm64") and architecture not in instances, f"Unexpected arch: {architecture}")
            manifest = descriptor(archive, item, MANIFEST)
            config = descriptor(archive, manifest["config"], CONFIG)
            check(config["os"] == "linux" and config["architecture"] == architecture, "Config platform mismatch")
            runtime = config["config"]
            check(runtime["User"] == "1000:1000", "Runtime container must run as UID:GID 1000:1000")
            labels = runtime.get("Labels") or {}
            check(labels.get("org.opencontainers.image.revision") == commit, "OCI revision label mismatch")
            if expected_version:
                check(labels.get("org.opencontainers.image.version") == expected_version, "OCI version label mismatch")
            for entry in runtime.get("Env", []):
                key = entry.partition("=")[0].upper()
                check(
                    not re.search(r"SECRET|TOKEN|PASSWORD|USERNAME|PRIVATE_KEY", key),
                    f"Sensitive environment variable leaked into image: {key}",
                )
            instances[architecture] = manifest["config"]["digest"]
        check(set(instances) == {"amd64", "arm64"}, "Both amd64 and arm64 manifests are required")
        return {"index": head["digest"], "configs": instances}


if __name__ == "__main__":
    try:
        expected_ver = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None
        print(json.dumps(inspect(sys.argv[1], sys.argv[2], expected_ver), sort_keys=True))
    except (ValueError, TypeError, OSError, tarfile.TarError, KeyError, IndexError, AttributeError) as exc:
        sys.exit(f"OCI inspection failed: {exc}")
