# 字幕校审台

供短剧译制编辑整理单集、单目标语种的字幕。导入带时间的剧本、SRT 和市场规格后，可以检查台词覆盖、译名和字幕可读性，保存审核决定，并以随附清单的 SRT 或 WebVTT 交付。

## 运行

需要 Node.js 22。依赖版本由锁文件固定。

```sh
npm ci
npm run build
npm test
npm run acceptance
```

`npm run acceptance` 使用本地合成剧本，实际导入待修改的字幕、核对修订和放行、导出交付并在接收端复核。

`npm run acceptance:access` 跑无障碍字幕稿的端到端验收（重叠抢话、敲门与对白同刻、背景声移动/省去、冲突拦截、签发与关键声响复核）。

查看 `node dist/cli.js --help` 可获得命令用法。输入与输出均采用 UTF-8。照 `fixtures/river-04.json` 的结构提供剧本、单一语言字幕轨、发行配置和可选的人工锚点。时间范围使用毫秒，始点包含在区间内，终点属于下一段。轨道的 `timeOffset` 会作用到全部字幕。人工锚点以剧本台词标识和 SRT 编号配对，矫正后的时间仍须落在配置的偏差以内。

## 无障碍字幕稿（SDH）

普通字幕轨仍按原规则处理：SRT 块必须编号唯一、时间不重叠（`ordered`），检查、审核决定与 `export`/`verify` 流程不变。需要交代看不见的说话人与声音时，另提供一份**无障碍稿**（独立 JSON，或在完整材料里加 `accessibility` 段，见 `fixtures/access-desk.json`、`fixtures/river-04-access.json`）。

稿中每条内容用 `category` 明确区分三类归属：

- `dialogue`：对白，必须带 `speaker`（可再给屏幕标签 `label`）；
- `narrative`：叙事性声音（敲门、铃声等影响剧情理解的关键声响），默认 `critical: true`；
- `background`：背景声音（环境声、音乐），默认 `critical: false`，容量不足时可移动或省去。

`layout` 是播放方声明的同屏排版限制：`maxConcurrent`（同屏块数）、`maxLines`、`maxColumns`（按字形列宽）、`maxCps`、`minDuration`、`maxShift`（允许的同步偏差毫秒）与 `lanes`（字幕空间，如 `bottom`/`top`，各带行数与列宽）。省略 `lanes` 时按 `maxConcurrent` 生成上下空间。

规划命令（无须创建工作区）：

```sh
node dist/cli.js access-inspect fixtures/access-desk.json
```

返回每项内容的**源时段**、**实际呈现时段**（`presentation`）、偏差（`drift`）与**字幕空间**（`space.lane`/区域锚点），以及 `occupancy` 同屏占用轨迹、`reading` 联合阅读负荷（对重叠簇做可抢占 EDF 调度，识别两块文字同时在屏时读不完的时段）、`retention` 关键内容保留矩阵和 `conflicts`。规划器按“关键内容优先 → 空间分 lane → 同步范围内最小平移 → 仅省去非关键背景”的顺序消解容量问题；对白不会被合并或改挂说话人，同一空间内重叠的两条对白会报 `attribution_confusion`。

无法自动满足的时段产生具体冲突（`screen_capacity`、`sync_limit`、`reading_overload`、`too_many_lines`、`line_too_wide`、`attribution_confusion`），每条带时间窗、涉及条目、证据、中文说明和建议动作。`block` 级冲突未消除时 `access-export` 拒绝签发并在错误 `details.conflicts` 中给出全部待处理项；`review` 级（如联合阅读负荷）可由编辑用决定文件放行：

```sh
node dist/cli.js access-export fixtures/access-desk.json exports decisions.json
node dist/cli.js access-verify exports/<delivery-id> [MANIFEST_SHA256]
```

`decisions.json` 形如 `{ "decisions": [{ "conflict": "<冲突 SHA-256>", "reviewer": "editor", "reason": "…" }] }`；硬性 block 冲突不能用放行覆盖，必须修改稿件或播放方声明。交付目录含 `accessibility.vtt`（带 `REGION` 与 `region:` cue 设置，允许重叠 cue）、`accessibility-report.json`（完整计划、冲突与决定）和 `manifest.json`（文件哈希、声明排版限制、`keySounds`/`keyDialogue` 保留清单）。接收端 `access-verify` 独立重算哈希、按声明限制复核每行宽度/行数/同屏峰值，并逐条核对关键声响与关键对白的 cue 确实存在且时段文本一致。`access-plan`、`access-deliver`、`sdh-inspect` 等是同一命令的别名，也支持 `access inspect|export|verify …` 分组写法。

## 编辑与发行

- `inspect` 计算对齐、问题和数量，无须创建工作区。场景或角色变更会切断多句共用字幕的配对。场景术语优先于用词相同的全局术语。
- `apply` 接收 `request`、`expected`、`operation` 三项。首次使用 `expected: null`，后续用命令返回的 `generation`。原样重提同一请求会得到原回执。工作区应位于支持硬链接和原子重命名的本地 Linux 文件系统。
- 传入 `{ "kind": "replace", "data": … }` 导入一份输入文件结构的材料。材料改变后建立新版本并重新开始审核。用 `compare` 比对两个版本。
- `worklist` 列出审核问题，支持按场景、字幕、问题代码、级别和处理状态筛选，可用 `offset`、`limit` 翻页。 `timeline` 可看字幕落在哪些台词上。 `suggest` 会在适用时给普通文本提供断行建议。
- 传入 `{ "kind": "decide", "decision": … }` 保存人工决定。决定含问题 ID `finding`、`outcome`（`waive` 或 `reopen`）、`reviewer` 和 `reason`。硬性阻断需要修订材料。
- 传入 `{ "kind": "deliver", "format": "vtt" }` 签发已完成审核的版本。使用返回的 `delivery` 标识执行 `export`。后续修改不会覆盖历史签发物。接收方使用 `verify` 检查文件和清单，也可以提供从独立可信渠道拿到的清单 SHA-256。
