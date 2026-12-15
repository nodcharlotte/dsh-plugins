# 标签页鲸鱼旋转（@local/dsh-tab-spin）

浏览器标签页里那只鲸鱼（favicon），在**有会话正在运行**时顺时针旋转；
所有会话都停下、插件被禁用或页面刷新时，立刻回到原来那张静态图标。

这是一个可完整删除的本地插件包：它不写配置文件、不存 localStorage、不改 DSH 本体，
页面里唯一的副作用是两个 `<link rel="icon">` 的 `href` 属性，且随时会被还原。

## 行为规格

| 参数 | 值 | 代码位置 |
| --- | --- | --- |
| 每帧角度 | 15°（24 帧一圈） | `client.js` → `STEP_DEGREES` |
| 帧间隔 | 70ms（≈14.3 帧/秒，一圈 1.68 秒） | `client.js` → `FRAME_MS` |
| 帧时钟 | **Worker**（后台标签页不被降频） | `client.js` → `WORKER_SOURCE` |
| 旋转中心 | 图标 viewBox 的 (25, 25) | `client.js` → `CENTER` |
| 方向 | 顺时针（SVG 正角度） | `buildFrames()` 里 `rotate(deg 25 25)` |
| 缩放 | **无**（按需求保持原大小） | 同上，没有 `scale()` |
| 触发条件 | **任意一个会话** `running === true`（本页的、别的会话的、子代理的都算） | `selectRunning()` |
| 是否尊重系统「减少动态效果」 | 默认不尊重 | `client.js` → `RESPECT_REDUCED_MOTION` |

帧不是重新画的图：它把 `favicon.svg` / `favicon-dark.svg` 的原文取出来，
在外面套一层 `<g transform="rotate(deg 25 25)">`，所以转动时的鲸鱼与静态鲸鱼
是同一份路径数据、同一尺寸、同一颜色（跟随系统深浅色）。

## 为什么是 15° 而不是 5°

试过 5°/24ms（72 帧）：视觉上与 15°/70ms **没有区别**。原因是浏览器对 favicon
的刷新本身有节流，页面的帧率喂得再密也上不去。既然上限在浏览器那一侧，
就回到 15°：同样的观感，1/3 的开销。

## 后台标签页为什么还能转

页面自己的 `setInterval` 在隐藏标签页里会被浏览器压到约 1 秒一次，
所以帧时钟放在一个极小的 Worker 里：Worker 只做一件事——每 70ms `postMessage(1)`，
页面收到消息就换一帧。消息事件不受页面定时器的降频限制。

兜底：如果页面 CSP 不允许 `blob:` Worker，或 Worker 建了却不回应，启动后 400ms 的探针
发现没有帧进来，就自动退回页面定时器（`source: "timer"`），并在 `error` 里写明原因——
此时后台仍会降到 1 秒/次，但前台一切正常，不会出现「什么都不转」的哑状态。

## 跟随哪个会话

跟的是「**任意**会话在跑」：本标签页正在看的那个、别的会话、子代理，只要有一个
`running`，鲸鱼就转；全部停下才停。这与侧边栏会话行上的「进行中」标记是同一份状态，
所以两边不会打架。

## 性能

每帧**我们的**开销：一次 `postMessage`、两次 `setAttribute`（字符串约 5KB）、一次取模，
量级是微秒。真正花时间的是浏览器自己：解析这份 3.6KB 的 SVG、栅格化成 16px、重绘标签条。
总开销 ≈ 帧率 × 单帧解码成本，与鲸鱼画多大无关。

- 15°/70ms：14.3 帧/秒，内存 24 个 data URL ≈ 120KB（只在本标签页存活）。
- **后台也在跑**：这是「后台也要转」的必然代价——隐藏时从约 1 次/秒变成约 14 次/秒。
- 嫌重就把 `FRAME_MS` 调大（`100` → 10 帧/秒，`140` → 7 帧/秒，转速相应变慢）。

## 诊断

页面控制台或任意能读 window 的地方看 `window.__dshTabSpin`：

```json
{ "state": "spinning", "error": null, "source": "worker",
  "frames": 24, "frame": 11, "ticks": 203, "gap": 70, "rate": 14,
  "starts": 1, "stops": 1, "instances": 1,
  "runningCount": 2, "runningIds": ["session-…", "session-…"],
  "href": "data:image/svg+xml,%3Csvg…", "session": "session-…", "running": true }
```

- `state`：`idle`（静止）、`spinning`、`reduced-motion`、`error`（看 `error` 字段）。
- `source`：`worker`（全速）或 `timer`（退回页面定时器）。
- `frame`：当前帧序号 0–23；`gap`：最近两帧的真实间隔；`rate`：本次旋转的平均帧率。
- `runningCount` / `runningIds`：当前有几个会话在跑、分别是哪些（就是触发旋转的依据）。
- `starts` / `stops`：启动/停止次数；`instances`：本页加载了几次这个模块（时钟始终只有一份）。

## 已知取舍

- **不缩放**：鲸鱼几乎占满 50×50 的 viewBox，转到 45° 附近时，尾巴尖和头部两个极端角
  会被裁掉约 1px（在浏览器渲染的 16px 尺寸下约 0.3px）。这是「保持原大小」的直接代价；
  若要消掉，只需在 `buildFrames()` 里加 `scale(0.78)`（会变小一点）。
- 浏览器对 favicon 的刷新本身有节流：再加密帧率也换不来更顺，想更顺只能降转速（调大 `FRAME_MS`）。
- 因为跟「任意会话」，只要有一个会话的 `running` 标志还在，图标就会一直转。这个标志
  与侧边栏「进行中」同源；若哪天觉得它「该停没停」，先看侧边栏那一行是不是也显示进行中。
- 窗口最小化时系统不重绘标签条，转了也看不见；切回来即恢复。
- 系统深浅色切换时，会用新配色的 favicon 重新生成帧，并从第 0 帧继续。

## 完整删除（回退到安装前）

三步，顺序无所谓，做完刷新一次页面：

```powershell
# 1) 从 profile 卸载（同时移除 profile package.json 里的依赖与 bundles 条目）
#    在 DSH 里执行：plugin_manager action=remove_bundle target=@local/dsh-tab-spin

# 2) 删除源码目录
Remove-Item -Recurse -Force '<本插件目录>'

# 3) 刷新浏览器页面（Ctrl+R）
```

校验：profile 的 `package.json` 里不再有 `@local/dsh-tab-spin`；
`Slots` 的 `shell.overlay` 里不再有 `tab-spin`；标签页图标恢复成 `./favicon.svg` / `./favicon-dark.svg`。

**即使什么都不做**，只要刷新页面或禁用插件，图标也会立刻回到静态状态——旋转只活在当前页面的内存里。
