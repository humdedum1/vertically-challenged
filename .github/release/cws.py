"""Chrome Web Store v2. No credential file, token logging or authenticated redirects."""

import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import sys
import time
import zipfile


def require(ok, reason):
    if not ok:
        raise SystemExit(reason)


def verify_package(path, version, digest):
    require(re.fullmatch(r"\d+(?:\.\d+){2,3}", version), "Invalid release version")
    require(path.is_file() and not path.is_symlink(), "Missing Chrome release ZIP")
    with path.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    require(actual == digest, "Chrome ZIP differs from packaged release")
    with zipfile.ZipFile(path) as z:
        require(z.namelist().count("manifest.json") == 1, "Expected one root manifest")
        require(z.getinfo("manifest.json").file_size < 1024**2, "Oversized manifest")
        manifest = json.loads(z.read("manifest.json"))
        require(manifest["version"] == version, "Manifest version does not match tag")
        require(manifest["manifest_version"] == 3, "Expected MV3 extension")
    print("Validated Chrome ZIP checksum and version", version)


def request(verb, suffix, body=None):
    publisher = os.environ["PUBLISHER_ID"]
    item = os.environ["EXTENSION_ID"]
    require(re.fullmatch(r"[a-p]{32}", item), "Check CWS_EXTENSION_ID")
    require(re.fullmatch(r"[a-zA-Z0-9_-]+", publisher), "Check CWS_PUBLISHER_ID")
    path = f"publishers/{publisher}/items/{item}"
    endpoint = ("/upload" if suffix == "upload" else "") + "/v2/" + path + ":" + suffix
    token = os.environ["CWS_ACCESS"]
    require(token, "Missing short-lived authorization")
    headers = {"Authorization": "Bearer " + token}
    if body is not None:
        headers["Content-Type"] = (
            "application/zip" if suffix == "upload" else "application/json"
        )
    conn = http.client.HTTPSConnection("chromewebstore.googleapis.com", timeout=60)
    try:
        conn.request(verb, endpoint, body=body, headers=headers)
        response = conn.getresponse()
        require(
            200 <= response.status < 300,
            f"Chrome Web Store {suffix}: HTTP {response.status}",
        )
        result = json.loads(response.read())
        require(
            result.get("name") == path and result.get("itemId") == item,
            "Store response did not identify the expected item",
        )
        return result
    finally:
        conn.close()


def main():
    mode = sys.argv[1]
    require(mode in ("verify", "check", "release"), "Unknown operation")
    if mode == "verify":
        verify_package(Path(sys.argv[2]), sys.argv[3], sys.argv[4])
        return
    if mode == "release":
        require(
            os.environ["GITHUB_REF"] == "refs/heads/main"
            and os.environ["GITHUB_EVENT_NAME"] in ("push", "workflow_dispatch"),
            "Not a main release",
        )
        version = os.environ["RELEASE_VERSION"]
        package = Path(f"vertically-challenged-{version}-chrome.zip")
        verify_package(package, version, os.environ["CHROME_SHA256"])
    status = request("GET", "fetchStatus")
    print("Chrome Web Store: item access confirmed")
    if mode == "check":
        return
    require(not status.get("takenDown"), "Item is taken down")
    require(
        status.get("lastAsyncUploadState") != "IN_PROGRESS",
        "Another upload is in progress",
    )
    require(
        status.get("submittedItemRevisionStatus", {}).get("state")
        not in ("PENDING_REVIEW", "STAGED"),
        "Existing submission pending or staged; review the dashboard",
    )
    result = request("POST", "upload", package.read_bytes())
    if result.get("crxVersion"):
        require(result["crxVersion"] == version, "Store returned a different version")
    state = result["uploadState"]
    for _ in range(30):
        if state != "IN_PROGRESS":
            break
        time.sleep(8)
        state = request("GET", "fetchStatus")["lastAsyncUploadState"]
    require(
        state == "SUCCEEDED",
        "Upload not confirmed. Review the dashboard; no automatic retry.",
    )
    print("Chrome Web Store: upload confirmed")
    if os.environ.get("AUTO_PUBLISH") != "true":
        return
    body = json.dumps(
        {"publishType": "DEFAULT_PUBLISH", "blockOnWarnings": True, "skipReview": False}
    ).encode()
    result = request("POST", "publish", body)
    require(
        result.get("state")
        in ("PENDING_REVIEW", "PUBLISHED", "PUBLISHED_TO_TESTERS", "STAGED"),
        "Submission not confirmed; check the dashboard",
    )
    print("Chrome Web Store: submission state", result["state"])
    for _ in range(6):
        status = request("GET", "fetchStatus")
        for key in ("submittedItemRevisionStatus", "publishedItemRevisionStatus"):
            rev = status.get(key, {})
            if rev.get("state") in (
                "PENDING_REVIEW",
                "PUBLISHED",
                "PUBLISHED_TO_TESTERS",
                "STAGED",
            ) and any(
                ch.get("crxVersion") == version
                for ch in rev.get("distributionChannels", [])
            ):
                print("Verified store revision", version, rev["state"])
                return
        time.sleep(5)
    raise SystemExit(
        "Submission sent, version not yet confirmed. Check the dashboard before retrying."
    )


if __name__ == "__main__":
    main()
