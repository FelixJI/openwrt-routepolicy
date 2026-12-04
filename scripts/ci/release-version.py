"""Resolve a stable release version; only auto mode updates package Makefiles."""
import argparse
import re
import subprocess
from pathlib import Path

VERSION = r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)"
PACKAGES = ("routepolicy", "luci-app-routepolicy")


def parse_version(value):
    if not re.fullmatch(VERSION, value):
        raise ValueError(f"无效正式版本：{value}")
    return tuple(map(int, value.split(".")))


def package_metadata(root):
    paths = [root / name / "Makefile" for name in PACKAGES]
    texts = [path.read_text(encoding="utf-8") for path in paths]
    metadata = []
    for text in texts:
        fields = {}
        for line in text.splitlines():
            key = re.match(r"^[ \t]*(?:(?:export|private|override|unexport)[ \t]+)*(PKG_VERSION|PKG_RELEASE)\b", line)
            if key:
                name = key[1]
                if name in fields or not line.startswith(name + ":="):
                    raise ValueError(f"{name} 必须使用唯一的规范赋值")
                fields[name] = line[len(name) + 2:]
        if not re.fullmatch(r"[1-9][0-9]*", fields.get("PKG_RELEASE", "")):
            raise ValueError("包发布序号缺失或非法")
        metadata.append((parse_version(fields.get("PKG_VERSION", "")), fields["PKG_RELEASE"]))
    if metadata[0] != metadata[1]:
        raise ValueError("两个包的版本与发布序号必须一致")
    return paths, texts, metadata[0]


def resolve(root, mode, tags, tag=""):
    paths, texts, (current, _) = package_metadata(root)
    if tag:
        if not tag.startswith("v") or parse_version(tag[1:]) != current:
            raise ValueError("tag 必须为 vX.Y.Z 且与两个包版本一致")
        return tag
    if mode not in ("patch", "minor", "major"):
        raise ValueError("必须选择 patch、minor 或 major")
    stable = [parse_version(t[1:]) for t in tags if re.fullmatch("v" + VERSION, t)]
    version = list(max([current, *stable]))
    index = {"major": 0, "minor": 1, "patch": 2}[mode]
    version[index] += 1
    version[index + 1:] = [0] * (2 - index)
    value = ".".join(map(str, version))
    for path, text in zip(paths, texts):
        text = re.sub(r"^PKG_VERSION:=.*$", f"PKG_VERSION:={value}", text, flags=re.M)
        text = re.sub(r"^PKG_RELEASE:=.*$", "PKG_RELEASE:=1", text, flags=re.M)
        path.write_text(text, encoding="utf-8", newline="\n")
    return "v" + value


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", default="patch")
    parser.add_argument("--tag", default="")
    query = parser.add_mutually_exclusive_group()
    query.add_argument("--check", action="store_true", help="仅校验两包的版本元数据")
    query.add_argument("--apk-version", action="store_true", help="输出两包共同的 APK 版本（含发布序号）")
    args = parser.parse_args()
    try:
        if args.check or args.apk_version:
            _, _, (version, revision) = package_metadata(Path.cwd())
            if args.apk_version:
                print(f"{'.'.join(map(str, version))}-r{revision}")
        else:
            tags = subprocess.check_output(["git", "tag", "--list"], text=True).splitlines()
            print(resolve(Path.cwd(), args.mode, tags, args.tag))
    except ValueError as error:
        parser.exit(1, f"{error}\n")
