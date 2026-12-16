"""Read bounded metadata only; do not extract or execute anything from the archive."""
import hashlib
import json
import re
import sys
import tarfile


SHA = re.compile(r"sha256:([0-9a-f]{64})")
INDEX = "application/vnd.oci.image.index.v1+json"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"


def check(condition):
    if not condition:
        raise ValueError("Unexpected OCI archive metadata")


def read_json(archive, name, expected_digest=None, expected_size=None):
    member = archive.getmember(name)
    check(member.isfile() and 0 < member.size <= 256_000)
    if expected_size is not None:
        check(member.size == expected_size)
    data = archive.extractfile(member).read()
    if expected_digest is not None:
        check(hashlib.sha256(data).hexdigest() == expected_digest)
    value = json.loads(data)
    check(isinstance(value, dict))
    return value


def descriptor(archive, value, media_type):
    check(value["mediaType"] == media_type)
    digest = SHA.fullmatch(value["digest"])
    check(digest is not None)
    return read_json(archive, "blobs/sha256/" + digest[1], digest[1], value["size"])


def inspect(path, commit):
    check(re.fullmatch(r"[0-9a-f]{40}", commit) is not None)
    with tarfile.open(path, "r:") as archive:
        names = [m.name for m in archive.getmembers()]
        check(len(names) == len(set(names)))
        outer = read_json(archive, "index.json")
        check(outer["schemaVersion"] == 2 and len(outer["manifests"]) == 1)
        head = outer["manifests"][0]
        index = descriptor(archive, head, INDEX)
        check(index["schemaVersion"] == 2 and index["mediaType"] == INDEX)
        instances = {}
        for item in index["manifests"]:
            architecture = item["platform"]["architecture"]
            check(item["platform"]["os"] == "linux")
            check(architecture in ("amd64", "arm64") and architecture not in instances)
            manifest = descriptor(archive, item, MANIFEST)
            config = descriptor(archive, manifest["config"], CONFIG)
            check(config["os"] == "linux" and config["architecture"] == architecture)
            runtime = config["config"]
            check(runtime["User"] == "1000:1000")
            check(runtime["Labels"]["org.opencontainers.image.revision"] == commit)
            for entry in runtime["Env"]:
                key = entry.partition("=")[0].upper()
                check(not re.search(r"(^ACR_)|SECRET|TOKEN|PASSWORD|REGISTRY|USERNAME|PRIVATE_KEY", key))
            instances[architecture] = manifest["config"]["digest"]
        check(set(instances) == {"amd64", "arm64"})
        return {"index": head["digest"], "configs": instances}


if __name__ == "__main__":
    try:
        print(json.dumps(inspect(sys.argv[1], sys.argv[2]), sort_keys=True))
    except (ValueError, TypeError, OSError, tarfile.TarError, KeyError, IndexError, AttributeError):
        sys.exit("OCI layout is not the expected two-platform PocketFamily image.")
