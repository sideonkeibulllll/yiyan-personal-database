# -*- coding: utf-8 -*-
"""把 Sonar 鼓组 SFZ 转成站点采样资产（个人学习用途）

用法：
    python tools/import-drums.py

输出：
    assets/drums/*.wav  (44.1kHz / 16bit / 立体声)
    assets/drums/manifest.json
"""
import json
import os
import re
import subprocess
import sys

SRC_ROOT = r"C:\Program Files\Cakewalk\Studio Instruments\SI-Drum Kit\Kits"
DEST = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "drums")
KIT_FILES = [
    "Kit 1 Kick.sfz",
    "Kit 1 Snare.sfz",
    "Kit 1 Hats.sfz",
    "Kit 1 Cymbal.sfz",
    "Kit 1 Crash.sfz",
    "Kit 1 Hi Tom.sfz",
    "Kit 1 Med Tom.sfz",
    "Kit 1 Floor Tom.sfz",
]

TAG_RE = re.compile(r"<([a-z_]+)>")


def parse_fields(body):
    marks = list(re.finditer(r"([a-z_0-9]+)=", body))
    out = {}
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(body)
        out[m.group(1)] = body[m.end():end].strip()
    return out


def parse_sfz(path):
    text = open(path, encoding="utf-8", errors="ignore").read()
    parts = TAG_RE.split(text)
    blocks = [(parts[i], parts[i + 1]) for i in range(1, len(parts) - 1, 2)]

    base = SRC_ROOT
    defaults = {}
    group = {}
    regions = []
    for tag, body in blocks:
        fields = parse_fields(body)
        if tag == "control":
            if "default_path" in fields:
                base = os.path.join(SRC_ROOT, fields["default_path"].strip("\\/"))
        elif tag == "global":
            defaults.update(fields)
        elif tag == "group":
            group = dict(fields)
        elif tag == "region":
            merged = dict(defaults)
            merged.update(group)
            merged.update(fields)
            if "sample" not in merged:
                continue
            merged["_src"] = os.path.join(base, merged["sample"].strip("\\/"))
            regions.append(merged)
    return regions


def num(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def main():
    os.makedirs(DEST, exist_ok=True)
    cache = {}
    out_regions = []
    total = 0

    for name in KIT_FILES:
        path = os.path.join(SRC_ROOT, name)
        if not os.path.exists(path):
            print("missing:", path)
            continue
        for r in parse_sfz(path):
            src = r["_src"]
            if not os.path.exists(src):
                continue
            if src not in cache:
                key = f"drums_{len(cache)}.wav"
                dst = os.path.join(DEST, key)
                subprocess.run(
                    ["ffmpeg", "-y", "-loglevel", "error", "-i", src,
                     "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", dst],
                    check=True,
                )
                cache[src] = key
                total += os.path.getsize(dst)
            out_regions.append({
                "file": cache[src],
                "key": int(num(r.get("key", 36))),
                "lovel": int(num(r.get("lovel", 0))),
                "hivel": int(num(r.get("hivel", 127))),
                "tune": num(r.get("tune", 0)),
                "volume": num(r.get("volume", 0)),
            })

    manifest = {"sampleRate": 44100, "regions": out_regions}
    with open(os.path.join(DEST, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, separators=(",", ":"))

    print(f"done: {len(cache)} samples, {len(out_regions)} regions, {total / 1048576:.1f} MB -> {DEST}")


if __name__ == "__main__":
    sys.exit(main())
