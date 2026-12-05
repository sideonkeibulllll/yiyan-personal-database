/**
 * 音乐渲染工具说明（写进作品的 guide.md）
 *
 * 只描述「工具能做什么、参数怎么填」，不规定曲式与和声——创作交给 AI。
 */
import { readWorkText, writeWorkText } from './workLibrary';

export const MUSIC_GUIDE_FILE = 'guide.md';

export const MUSIC_GUIDE_MD = `# 音乐渲染工具说明

这个作品里只要存在 \`score.json\`，应用就会自动把它渲染成 \`render.wav\`。
你负责写乐谱，音色、混音、母带由渲染站完成。

## 文件约定

| 文件 | 谁写 | 说明 |
|---|---|---|
| score.json | AI | 乐谱，唯一需要手写的文件 |
| render.wav | 应用 | 渲染结果，别手动改 |
| render.json | 应用 | 渲染状态（status / duration / error / renderedAt） |
| guide.md | 应用 | 本说明 |

## score.json

\`\`\`json
{
  "title": "曲名",
  "tempo": 72,
  "reverb": 0.36,
  "swing": 0,
  "humanize": 0.25,
  "tempoMap": [{ "beat": 0, "bpm": 72 }],
  "tracks": [
    {
      "instrument": "piano",
      "gain": 0.75,
      "pan": -0.1,
      "send": 0.3,
      "delay": 0,
      "width": 0.6,
      "articulation": "legato",
      "eq": { "low": 0, "mid": 0, "high": 0 },
      "comp": { "threshold": -18, "ratio": 3 },
      "notes": [
        { "pitch": 57, "start": 0, "dur": 1.4, "vel": 80 }
      ]
    }
  ]
}
\`\`\`

- start / dur 单位是**拍**，tempo 是 BPM
- pitch 是 MIDI 音高（21–108），vel 是 1–127
- 限制：音轨 ≤ 24、音符 ≤ 6000、总时长 ≤ 240 秒
- 每次保存 score.json 都会自动重新渲染（覆盖 render.wav）

## 音源

| instrument | 说明 |
|---|---|
| piano | 钢琴（合成） |
| epiano | 电钢（Wurlitzer 采样） |
| strings | 弦乐（真实采样，四声部） |
| choir | 人声合唱（合成） |
| pad | 氛围铺底（合成） |
| brass | 铜管（合成） |
| flute | 长笛（合成） |
| pluck | 拨弦（物理建模） |
| organ | 管风琴（合成） |
| bell | 钟琴（合成） |
| marimba | 马林巴（合成） |
| bass | 指弹贝斯（采样） |
| bass-picked | 拨弦贝斯（采样） |
| drums | 鼓组（采样，多力度层） |
| synth | 合成主音（减法合成） |

## 奏法

只有 strings 支持 \`articulation\`：\`legato\`（默认）、\`staccato\`、\`tremolo\`、\`pizz\`。
也可以写在单个音符上：\`{ "pitch": 60, "start": 0, "dur": 1, "vel": 80, "art": "pizz" }\`。

## 混音参数（可选）

| 参数 | 范围 | 作用 |
|---|---|---|
| gain | 0–2 | 轨道音量 |
| pan | -1–1 | 声像 |
| send | 0–1 | 混响发送量 |
| delay | 0–1 | 延迟发送量（需全局 delay 开启） |
| width | 0–1 | 立体声宽度（弦乐/合唱/铺底） |
| eq | -12–12 dB | low / mid / high 三段 |
| comp | threshold -60–0, ratio 1–20 | 轨道压缩 |

全局：\`reverb\`（0–0.9）、\`delay: { time, feedback }\`、\`swing\`（0–1）、\`humanize\`（0–1）、\`tempoMap\`。

## 鼓组键位

35/36 底鼓 · 37 边击 · 38 军鼓 · 39 拍手 · 41–50 通鼓 · 42/44 闭镲 · 46 开镲 · 49/57 强音镲 · 51/59 叮叮镲。

## 工作方式

1. 写或修改 score.json 并保存 → 应用自动渲染
2. 读 render.json 确认 status / duration / error
3. 需要试听就打开作品里的 render.wav
4. 想改就继续改 score.json，渲染会覆盖旧结果
`;

/** 作品第一次出现乐谱时补一份工具说明；已有 guide 则追加，不覆盖 */
export async function ensureMusicGuide(work: string): Promise<void> {
  try {
    const existing = await readWorkText(work, MUSIC_GUIDE_FILE);
    if (existing && existing.text.includes('score.json')) return;
    const content = existing && existing.text.trim()
      ? `${existing.text.trimEnd()}\n\n---\n\n${MUSIC_GUIDE_MD}`
      : MUSIC_GUIDE_MD;
    await writeWorkText(work, MUSIC_GUIDE_FILE, content, { reason: 'system' });
  } catch {
    /* 说明写不进去不影响渲染 */
  }
}
