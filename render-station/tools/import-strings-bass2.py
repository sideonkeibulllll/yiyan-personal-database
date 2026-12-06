# -*- coding: utf-8 -*-
"""追加：第一小提琴强奏层 + 拨弦贝斯采样（个人学习用途）"""
import json
import os
import re
import subprocess
import sys

DEST_ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets")

JOBS = [
    {
        "name": "violins-forte",
        "root": r"C:\Program Files\Cakewalk\Studio Instruments\SI-String Section\Multisamples",
        "sfz": "1st Violins Legato Down f.sfz",
        "rate": 44100,
    },
    {
        "name": "bass-picked",
        "root": r"C:\Program Files\Cakewalk\Studio Instruments\SI-Bass Guitar\Multisamples",
        "sfz": "Picked Bass.sfz",
        "rate": 44100,
    },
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
    base = os.path.dirname(path)
    defaults = {}
    group = {}
    regions = []
    for tag, body in blocks:
        body = re.sub(r"//[^\n]*", "", body)
        fields = parse_fields(body)
        if tag == "control":
            if "default_path" in fields:
                rel = fields["default_path"].splitlines()[0].strip().strip("\\/")
                base = os.path.join(os.path.dirname(path), rel)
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
    for job in JOBS:
        dest = os.path.join(DEST_ROOT, job["name"])
        os.makedirs(dest, exist_ok=True)
        sfz_path = os.path.join(job["root"], job["sfz"])
        if not os.path.exists(sfz_path):
            print("missing:", sfz_path)
            continue

        cache = {}
        regions = []
        total = 0
        for r in parse_sfz(sfz_path):
            src = r["_src"]
            if not os.path.exists(src):
                continue
            if src not in cache:
                key = f"{job['name']}_{len(cache)}.wav"
                dst = os.path.join(dest, key)
                subprocess.run(
                    ["ffmpeg", "-y", "-loglevel", "error", "-i", src,
                     "-ar", str(job["rate"]), "-ac", "1", "-c:a", "pcm_s16le", dst],
                    check=True,
                )
                cache[src] = key
                total += os.path.getsize(dst)

            key_pitch = int(num(r.get("pitch_keycenter", r.get("key", r.get("lokey", 60)))))
            regions.append({
                "file": cache[src],
                "key": key_pitch,
                "lokey": int(num(r.get("lokey", key_pitch))),
                "hikey": int(num(r.get("hikey", key_pitch))),
                "tune": num(r.get("tune", 0)),
                "volume": num(r.get("volume", 0)),
                "lovel": int(num(r.get("lovel", 0))),
                "hivel": int(num(r.get("hivel", 127))),
            })

        with open(os.path.join(dest, "manifest.json"), "w", encoding="utf-8") as f:
            json.dump({"sampleRate": job["rate"], "regions": regions}, f,
                      ensure_ascii=False, separators=(",", ":"))
        print(f"{job['name']}: {len(cache)} samples, {len(regions)} regions, {total / 1048576:.1f} MB")


if __name__ == "__main__":
    sys.exit(main())
