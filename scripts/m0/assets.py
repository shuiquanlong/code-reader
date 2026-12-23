"""Compare local M0 VSIX files without extracting or executing the archives."""
import argparse
import csv
import hashlib
import json
import re
from pathlib import Path
from zipfile import ZipFile


def check(condition, description):
    if not condition:
        raise ValueError(description)


def inventory(path):
    entries = {}
    with ZipFile(path) as package:
        for info in package.infolist():
            key = info.filename
            check(key not in entries, f"Duplicate asset {key}")
            data = package.read(info)
            entries[key] = (info.file_size, info.compress_size, hashlib.sha256(data).hexdigest())
        manifest = json.loads(package.read("extension/package.json"))
    print(path.name, path.stat().st_size, len(entries), hashlib.sha256(path.read_bytes()).hexdigest())
    return entries, manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path)
    parser.add_argument("trim", type=Path)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    before, upstream = inventory(args.base)
    after, local = inventory(args.trim)
    check(upstream["name"] == "tracer-code-flow" and upstream["version"] == "0.0.8", "Wrong upstream")
    check(local["publisher"] == "local-dev" and local["name"] == "code-reader-local", "Wrong local ID")
    original = {c["command"].removeprefix("tracer.") for c in upstream["contributes"]["commands"]}
    expected = {"codeReader." + c for c in original - {"newAdr", "openAdr", "loadCoverage"}}
    check(expected == {c["command"] for c in local["contributes"]["commands"]}, "Unexpected command list")
    check(any("GalaxyView-" in key for key in before), "Missing original Galaxy bundle")
    check(not any(re.search(r"GalaxyView|/three[.-]|/test/|\.map$|/media/(icon.png|tracer.svg)", key, re.I)
                  for key in after), "Unexpected local asset")
    check("extension/media/reader.svg" in after, "Missing local icon")
    frozen = {k for k in before if k.endswith(".wasm")}
    check(len(frozen) == 20 and frozen == {k for k in after if k.endswith(".wasm")}, "Changed WASM list")
    frozen.update(["extension/LICENSE.txt", "extension/dist/grammars/LICENSE-tree-sitter-lua.md"])
    for key in frozen:
        check(key in after and before[key][2] == after[key][2], f"Changed or missing {key}")
    check(args.report.resolve() not in (args.base.resolve(), args.trim.resolve()), "Output overlaps input")
    with args.report.open("w", encoding="utf-8", newline="") as output:
        rows = csv.writer(output, lineterminator="\n")
        rows.writerow(["path", "change", "base_bytes", "base_zip_bytes", "base_sha256",
                       "trim_bytes", "trim_zip_bytes", "trim_sha256"])
        for key in sorted(before.keys() | after.keys()):
            a, b = before.get(key), after.get(key)
            if not a or not b:
                change = "added" if b else "removed"
            else:
                change = "same" if a[2] == b[2] else "modified"
            rows.writerow([key, change, *(a or [""] * 3), *(b or [""] * 3)])


if __name__ == "__main__":
    main()
