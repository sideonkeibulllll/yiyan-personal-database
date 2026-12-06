# -*- coding: utf-8 -*-
"""把 Sonar 弦乐 SFZ 转成站点可用的采样资产（个人学习用途）

用法：
    python tools/import-samples.py

输出：
    assets/strings/*.wav   (44.1kHz / 16bit / 立体声)
    assets/strings/manifest.json
"""
import json
import os
import re
import subprocess
import sys
import tempfile

SRC_ROOT = r"C:\Program Files\Cakewalk\Studio Instruments\SI-String Section\Multisamples"
DEST = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "strings")

SETS = [
    ("violins", "legato", "Violins Legato.sfz"),
    ("violas", "legato", "Violas Legato.sfz"),
    ("celli", "legato", "Celli Legato.sfz"),
    ("basses", "legato", "Basses Legato.sfz"),
    ("violins", "detache", "Violins Detache.sfz"),
    ("violas", "detache", "Violas Detache.sfz"),
]


def parse_sfz(path):
    text = open(path, encoding="utf-8", errors="ignore").read()
    m = re.search(r"default_path=([^\r\n]+)", text)
    base = os.path.join(SRC_ROOT, m.group(1).strip()) if m else SRC_ROOT
    regions = []
    for line in text.splitlines():
        if "sample=" not in line:
            continue
        # 按 opcode= 切分，兼容文件名里的空格
        marks = list(re.finditer(r"([a-z_0-9]+)=", line))
        fields = {}
        for i, mk in enumerate(marks):
            end = marks[i + 1].start() if i + 1 < len(marks) else len(line)
            fields[mk.group(1)] = line[mk.end():end].strip()
        if "sample" not in fields:
            continue
        name = fields["sample"].strip().strip("\\/")
        fields["_src"] = os.path.join(base, name)
        regions.append(fields)
    return regions


def to_float(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def main():
    os.makedirs(DEST, exist_ok=True)
    cache = {}
    manifest = {"sampleRate": 44100, "sets": {}}
    total = 0

    for inst, art, sfz_name in SETS:
        sfz_path = os.path.join(SRC_ROOT, sfz_name)
        if not os.path.exists(sfz_path):
            print("missing sfz:", sfz_path)
            continue
        regions = parse_sfz(sfz_path)
        out_regions = []
        for r in regions:
            src = r["_src"]
            if not os.path.exists(src):
                continue
            if src not in cache:
                key = f"{inst}_{art}_{len(cache)}.wav".replace(" ", "_")
                dst = os.path.join(DEST, key)
                cmd = [
                    "ffmpeg", "-y", "-loglevel", "error",
                    "-i", src, "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", dst,
                ]
                subprocess.run(cmd, check=True)
                cache[src] = key
                total += os.path.getsize(dst)
            seen = cache[src]
            out_regions.append({
                "file": seen,
                "key": int(to_float(r.get("pitch_keycenter", r.get("key", 60)))),
                "lokey": int(to_float(r.get("lokey", 0))),
                "hikey": int(to_float(r.get("hikey", 127))),
                "tune": to_float(r.get("tune", 0)),
                "volume": to_float(r.get("volume", 0)),
                "lovel": int(to_float(r.get("lovel", 0))),
                "hivel": int(to_float(r.get("hivel", 127))),
                "release": to_float(r.get("ampeg_release", 0.3)),
            })
        manifest["sets"].setdefault("strings", {}).setdefault(art, []).extend(out_regions)
        print(f"{sfz_name}: {len(out_regions)} regions")

    with open(os.path.join(DEST, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, separators=(",", ":"))

    print(f"done: {len(cache)} samples, {total / 1048576:.1f} MB -> {DEST}")


if __name__ == "__main__":
    sys.exit(main())
