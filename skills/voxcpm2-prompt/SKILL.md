---
name: voxcpm2-prompt
description: 将口语需求、台词或剧本改写成可直接传给本机 VoxCPM2 的配音提示词。用于声音设计、参考音色的情绪和语速调整、录音续写、方言配音及长文本分段，给出推理参数和兼容的 Python 调用。
---

# VoxCPM2 提示词优化

交付给用户可复制的 `model.generate()` 输入。情绪、语速与风格用文本首部的英文自然语言指令表达，格式为 `(English delivery direction)目标语言正文`。用半角括号，右括号后直接接正文，每段最多一条控制指令。根据下表决定是否加指令及传入哪组参考音频参数。

## 选择生成模式

| 模式 | 根据用户意图选择 | `text` 和音频参数 |
|---|---|---|
| **Voice Design · 声音设计** | 无参考录音，需要设计音色、表演方式或方言。 | 指令按需求组合角色、音色、情绪、语速与场景。用户只指定方言时，简短方言名即可。只传 `text` 和推理参数。 |
| **Controllable Cloning · 可控克隆** | 有参考录音，需要保留说话人的音色，可调整情绪、语速、表达或目标方言。 | 传 `reference_wav_path`。指令只写目标情绪、节奏、表达方式或方言，把年龄、性别和基础音色交给参考录音。单纯复用音色时可省略指令。 |
| **Ultimate Cloning · 录音续写** | 用户希望延续参考录音原有的节奏和情绪，且有参考片段的逐字转写。 | 目标 `text` 直接写后续台词，省略指令。用 `prompt_wav_path` 和逐字 `prompt_text` 配对，可再把同一片段传给 `reference_wav_path` 以提高相似度。 |
| **Basic TTS · 基础朗读** | 无参考录音，按自然中性语气朗读。 | `text` 直接写正文，省略指令与音频参数。 |

参考录音建议选至少约 5 秒的清晰单人语音。录音续写缺少逐字转写时，先给目标台词并指出调用还需要录音原文。保留参考转写的实际用词，另行润色目标台词。有录音且主要意图是改变表演时，使用可控克隆。

## 改写台词与控制指令

1. **先写正文。** 把书面句式改成自然的说话顺序，保留人名、事实、数字和原意。用户要求逐字朗读时，照录目标台词。用标点安排停连和句尾语气，必要时在关键情绪处用一个 `[sigh]` 或 `[laughing]`。
2. **把方言写进正文。** 使用目标方言的词汇、语序和语气助词。粤语可用「點解」「仲未」「睇」「快手啲」，四川话可用「咋个」「巴适」「要得」。按用户指定地区和人物口吻选词，专名照原文。指定方言的声音设计与可控克隆在指令中写英文方言名，录音续写只在正文体现方言。
3. **长文本按意群拆分。** 单段约超过 80 个汉字或 40 个英文词时，优先沿句末或自然停顿拆成 1–3 句一段。把片段编号写在提示词外面，逐段提供可独立调用的 `text`。各段保持说话人、方言和基调，可按叙事节拍改变情绪或停顿。按所选模式给每段加一条指令或保持纯正文。
4. **最后写指令。** 用约 5–18 个英文词给出可听见的表现，如 `measured pace, restrained regret, with a short pause before the last phrase`。简单方言指令可更短。

## 推荐参数和调用

| 参数 | 选值 |
|---|---|
| `cfg_value` | 从 `2.0` 开始。自然朗读或以音色保真为主可试 `1.8–2.0`，需要更明显的表演指令可试 `2.2–2.6`。每次只调一个变量，先在 `1.0–3.0` 范围内试听。 |
| `inference_timesteps` | 标准从 `10` 开始。细腻转折或情绪段可试听 `15–20`。 |
| `seed` | 比较措辞或参数时固定 `0–4294967295` 内的整数，例如 `42`。比较不同演绎时改变种子并记录选中的值。独立生成长文片段时，每段按给出的固定种子重新设值，方便单独复测。 |

参数范围是试听起点。Python 片段假定 `model` 已在本机加载，调用使用 `text`、`cfg_value`、`inference_timesteps` 和模式需要的音频参数。对 Bowerbird 固定的 `voxcpm==2.0.3`，在生成前设置种子。只有确认实际 SDK 支持 `seed` 关键字时，才把它传给 `model.generate()`。

```python
import random
import numpy as np
import torch

seed = 42
random.seed(seed)
np.random.seed(seed)
torch.manual_seed(seed)
if torch.cuda.is_available():
    torch.cuda.manual_seed_all(seed)

wav = model.generate(
    text="(Casual Cantonese, brisk pace, a restrained note of impatience)呢份方案點解仲未改好呀？客戶下晝就要睇喇，快手啲啦。",
    reference_wav_path="boss.wav",
    cfg_value=2.2,
    inference_timesteps=10,
)
```

用户点名 **Bowerbird 角色声音卡片**时，按卡片支持的克隆路径交付。手写英文指令的可控克隆将「语种」选为「自动（随台词）」，使用未填写录音原文的参考。录音续写同样选「自动（随台词）」，保留准确转写且只贴正文。选定具体语种时，卡片为每段添加语种前缀并使用参考音色，此时贴目标方言正文即可。使用手写控制指令的长文按段分别提交。卡片在「高级设置」接收种子，`cfg_value` 为 `2.0`，试听用 8 步，正式配音用 12 步。声音设计、基础朗读和自定义 CFG 或步数用独立 Python 调用。

## 返回格式

1. **生成模式**。给出模式和选择依据。
2. **优化后提示词**。用代码块给出可直接复制的 `text`，长文按片段顺序列出。
3. **推荐参数与调用**。给出确定的 `cfg_value`、`inference_timesteps`、`seed` 和匹配模式的 Python 示例。需要音频时使用用户给出的路径和准确转写，并指出缺失的输入。用户使用卡片时，同时给出对应的粘贴和设置方式。
4. **调优说明**。简述影响听感的改写，给出一个具体试听变量。

## 示例

| 请求 | 适用模式及优化后 `text` | 参数起点 `cfg_value` / `inference_timesteps` / `seed` |
|---|---|---|
| 深夜电台男主播，低沉磁性，有一点遗憾 | 声音设计。`(Male late-night radio host, low resonant voice, measured pace, restrained regret)后来啊，我们各自走散在人海里……连一句正式的告别都没有。` | `2.2 / 15 / 42` |
| 用 `boss.wav` 的音色，讲粤语并催一下进度 | 可控克隆。`(Casual Cantonese, brisk pace, a restrained note of impatience)呢份方案點解仲未改好呀？客戶下晝就要睇喇，快手啲啦。` | `2.2 / 10 / 42` |
| 用四川话吐槽等了半小时，路上一动也没动 | 声音设计。`(Casual Sichuanese, mildly frustrated, conversational pace)今天路上堵惨了哦，等了半个钟头，一哈都没动，脑壳都遭整痛了。` | `2.2 / 10 / 42` |
| 用 `host.wav` 和逐字转写接着念，延续录音的节奏 | 录音续写。`我们接着聊刚才那个问题。` 配对传入录音与原文。 | `2.0 / 10 / 42` |
| 中性朗读到店时间 | 基础朗读。`门店上午九点开始营业。` | `2.0 / 10 / 42` |

[OpenBMB VoxCPM2 Cookbook](https://voxcpm.readthedocs.io/en/latest/cookbook.html) · [Python API](https://voxcpm.readthedocs.io/en/latest/reference/api.html) · [2.0.3 发布源码](https://github.com/OpenBMB/VoxCPM/blob/2.0.3/src/voxcpm/core.py)
