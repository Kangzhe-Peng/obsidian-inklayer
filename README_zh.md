# inklayer

[English](README.md) | 简体中文

面向 Obsidian 的通用手写笔记与 PDF 批注插件，重点优化长笔画、密集笔画与缩放渲染性能，实现手写笔压感校准及 PDF 底图叠加架构。

> **上游归属说明**：本项目基于开源项目 **InkedMark**（MIT 协议）进行二次开发与架构重构。完整保留原项目版权声明与许可条款，继承与新增边界见下文及 [`LICENSE`](LICENSE)、[`NOTICE.md`](NOTICE.md)。

## 演示

### 完整原速手写演示

![英文、中文与数学公式完整手写演示](docs/assets/demo-math-writing.gif)

### PDF 圈画、高亮与擦除

![PDF 圈画、高亮与擦除演示](docs/assets/demo-pdf-annotation.gif)

### 笔记缩放

![笔记缩放演示](docs/assets/demo-note-zoom.gif)

## 上游继承与本次改动边界

为保持工程归属清晰，下表列出当前版本与上游基线快照（`25515b65ce0e`）的主要模块边界：

| 模块         | 上游基线继承                                                                       | 本次重构 / 新增                                                                             |
| :--------- | :--------------------------------------------------------------------------- | :------------------------------------------------------------------------------------ |
| **画布渲染**   | 双层 Canvas（`dry` / `wet`）基础、单笔追加绘制、坐标换算                                       | 三层墨迹 Canvas（`dry` / `wetHead` / `wet`）完成头部缓存、尾部更新及提交过渡；单笔轮廓计算量由 $O(n^{2})$ 优化到 $O(n)$ |
| **缩放与选区**  | 点与矩形基础命中检测、命令模式 `History`                                                    | 缩放过程按 RAF 帧合并；虚拟纸张坐标固定与缓存；复用 `Path2D` 矢量轮廓并按画面范围重绘 Canvas                             |
| **输入与几何**  | `PointerController`、`coalesced` 采样与 `PalmRejection` 框架、`perfect-freehand` 包装 | 引导式压感校准（取测试笔迹 5 与 95 百分位做线性归一化）；针对数学公式短笔触设计短笔绘制                                       |
| **PDF 批注** | —                                                                            | 基于 `PDF.js` 的伴生文件批注叠加                                                                 |
| **性能回归**   | —                                                                            | 3 组确定性操作计数门禁与排队模型                                                                     |

## 架构概览

`wetHead`、`wet`、`dry` 都是 Canvas；普通笔分支指满足增量缓存条件的笔触。
三张墨迹画布的职责分别是：
- **`dry`**：保留已经提交的笔迹。
- **`wetHead`**：普通笔的稳定前段缓存；细笔路径中复用为完整同步预览和提交过渡。
- **`wet`**：更新当前笔的动态尾部，也承载部分选择预览。

为了兼顾显示效果和性能，普通笔是“wetHead 留住头部，wet 反复替换尾部”；特殊的细笔是“wet 不显示，wetHead 反复替换整笔”。

```mermaid
flowchart TD
    A([落笔开始]) --> B["记录笔迹点"]
    B --> C{"笔触类型"}

    C -->|普通笔| D{"积累到新的稳定段32个数据点？"}
    D -->|有| E["wetHead：追加新笔迹片段<br/>保留原有头部像素"]
    D -->|无| F["wet：清除上次尾部的区域（用来更新笔触尖端形状）<br/>wet：画出当前尾部并显示"]
    E --> F

    C -->|细笔（按基准像素宽度区分）| H["隐藏 wet，不显示和使用尾部层<br/>清空 wetHead 的旧预览像素<br/>wetHead：重画当前整笔并显示，确保细笔整体绘制"]

    F --> L{"等待下一次输入<br/>是否抬笔？"}
    H --> L
    L -->|否| B
    L -->|是| N(["记录最终点<br/>将完成的整笔追加到 dry<br/>交接完成后<br/>隐藏 wet 和 wetHead<br/>本笔结束"])
```

## 核心工程与数学设计

### 1. 三层增量渲染与滑动窗口

（[`src/canvas/renderer.ts`](src/canvas/renderer.ts)）

将墨迹拆分为干墨层（`dry`）、稳定头部层（`wetHead`）与动态尾部层（`wet`）。设当前笔画已有 $n$ 点、已固化至 `wetHead` 层 $c$ 点，采用 **64 点尾部 + 32 点步长 + 10 点接缝** 分段生成轮廓：

$$
t = \max(0, n - 64), \qquad b = \begin{cases} t, & t - c \ge 32 \\ c, & t - c < 32 \end{cases}
$$

$$
\text{固化段} = [\max(0, c - 10),\, b], \qquad \text{动态尾段} = [\max(0, b - 10),\, n]
$$

* **复杂度优化**：上游 InkedMark 中新追加点，需要对原有点一起计算和重绘，本项目仅对笔迹尾部做局部区域擦除重绘，单笔轮廓输入点数由 $O(n^2)$ 降至 $O(n)$。
* 为保证视觉效果，荧光笔、极细宽度笔不采用此方案

### 2. 缩放操作按帧合并，缩放过程矢量图形复用

（[`src/canvas/zoom.ts`](src/canvas/zoom.ts)、[`src/canvas/renderer.ts`](src/canvas/renderer.ts)、[`src/view/ink-surface.ts`](src/view/ink-surface.ts)）

笔迹以固定坐标存储并缓存 `Path2D` 矢量轮廓：
* **帧合并与边界缓存**：高频缩放事件按屏幕刷新帧（RAF）合并提交（事件数 $E \to$ 帧数 $F$）；缩放期间复用缓存的文档高度边界，不再逐事件扫描全文档点集。
* **取消笔迹矢量轮廓重算**：缩放过程复用原有的 `Path2D` 笔迹轮廓，只需根据画面范围计算并重绘 Canvas 可见区，无需重算几何轮廓。

### 3. 引导式压感校准与短笔修正

（[`src/ink/calibration.ts`](src/ink/calibration.ts)、[`src/ink/pressure.ts`](src/ink/pressure.ts)、[`src/ink/freehand.ts`](src/ink/freehand.ts)）

* **引导式压感校准**：不同手写笔的有效压感范围差异很大，直接用最大/最小值归一化容易被极轻或极重的异常点带偏。测试板在采集有效笔触后，取 $P_{05}/P_{95}$ 分位数，将常用力度区间线性映射到 $[0, 1]$，再由用户通过选择四种曲线和 $\gamma$ 参数微调手感。
* **短笔修正**：数学角标、小数点等极细短笔在底层自由手写库的固定阈值下容易失真或退化。代码对点数过少的短笔先沿最长边插值补点，并将极细短笔放大计算轮廓后再等比缩回解决细笔拟合效果问题；位置不变的单点仍然保留而非取消（更符合数学公式手写）。

> 完整公式、五步校准操作及已知局限见 [`docs/math-calibration.md`](docs/math-calibration.md)。

### 4. `PDF.js` 伴生文件批注叠加

（[`src/pdf/pdf-controller.ts`](src/pdf/pdf-controller.ts)、[`src/model/pdf-document.ts`](src/model/pdf-document.ts)、[`src/view/paged-background.ts`](src/view/paged-background.ts)）

通过 `<原文件名>.ink.md` 伴生文件保存笔迹与源文档元数据，不会改写原始 PDF 文件。将多页 PDF（宽 $w_i$、高 $h_i$、页间距 $g = 24$、最大页宽 $W = \max_i w_i$）映射到统一纸张坐标：

$$
x_i = \frac{W - w_i}{2}, \qquad y_i = \sum_{j < i} (h_j + g)
$$

## 确定性复杂度与回归门禁

> **口径说明**：本节所有指标均来自固定负载下的确定性计数模型，用于验证算法复杂度降阶与防止代码迭代退化，**不等同于平板/手机端的实测帧率（FPS）和端到端触控延迟**。核心结论应以复杂度为准。

### 1. 门禁验证机制

- **`input-gate`**：在内存中直接调用滑动窗口切分函数 `planWetInkWindow`，逐帧累计长笔轮廓输入点数，并运行正常／过载双场景的合成排队模型，验证主线程阻塞时的漏起笔检出能力。
- **`selection-gate` 与 `zoom-gate`**：属于预先设定负载进行公式计算 + 静态检查，二者不启动浏览器采集真机帧率，只是理论演示。

### 2. 复杂度与操作计数对照

| 指标       | 固定负载                                                   | 复杂度变化                                   | 相对旧模型变化（比值 / 降幅）      |
| :------- | :----------------------------------------------------- | :-------------------------------------- | :-------------------- |
| 长笔轮廓输入点数 | $n = 5000$ 点，每帧 $+4$ 点                                 | **$O(n^2) \to O(n)$**                   | 约 $1/27.1$，$-96.31\%$ |
| 缩放边界点访问  | $D = 96{,}000$ 点（4000 笔 $\times$ 24 点），$E = 240$ 次缩放事件 | **$O(E \cdot D) \to O(D)$**             | $1/240$，$-99.58\%$    |
| 选区移动坐标写入 | $S = 600$ 笔 $\times$ 40 点，$E = 240$ 次移动                | **$O(E \cdot SP) \to O(SP)$**           | $1/240$，$-99.58\%$    |
| 选区移动路径绘制 | 文档 $N = 4000$ 笔，选中 $S = 600$ 笔，$F = 60$ 帧显示提交          | **$O(E \cdot N) \to O(N + F \cdot S)$** | 约 $1/21.8$，$-95.42\%$ |

### 3. 未优化前基线对照

- **长笔**：在持续输入时，每次都把当前笔画所有累计的点重新传入 `perfect-freehand` 生成完整轮廓。
- **缩放**：未按 RAF 帧合并双指事件且未缓存纸高，逐个事件地扫描文档点，重算边界。
- **选区移动旧模型**：对应无湿墨覆盖层预览时，拖动期间，每个移动事件都改写选中的笔迹坐标，并且完全重绘 `dry` 层。

### 4. 适用范围与未计入项：

- 长笔 $O(n^2) \to O(n)$ 仅适用于普通不透明笔；极细笔、荧光笔笔触为保证显示效果回退原有模型。
- 表格中的 $F = 60$ 为帧合并模型的输入假设，并非实测达到 60 FPS
- 所有操作计数均不含内存数组分配、Canvas 像素擦除及移动端 GPU 合成耗时。

### 5. 本地复现命令

```bash
npm run test:input-gate -- --json
npm run test:selection-gate
npm run test:zoom-gate
```


## 隐私与网络行为说明

- **本地 PDF Worker**：`pdf.worker.min.mjs` 随插件分发并在本地运行，不请求公网 CDN。PDF 批注不需要在线识别 API Key。
- **在线手写识别（LLM）**：云端识别仅在用户配置 API Key 并主动触发识别后运行，届时将笔迹图像发送至所选服务商。用户自行配置的本地/自托管端点按该端点的鉴权要求处理，可能不需要 Key。
- **实验性本地识别（TrOCR）**：首次使用需要联网下载模型权重及所需运行资源，之后在本地进行识别计算；能否离线使用取决于这些资源是否仍保存在缓存中。

## 安装与本地构建

### 手动安装（4 文件发布包）

由于 PDF 解析在独立的本地 Web Worker 线程中运行（不依赖公网 CDN，保证离线可用且与主库版本严格一致），安装时需确保以下 **4 个文件** 均位于 `<你的 Vault>/.obsidian/plugins/inklayer/` 目录下：

1. `main.js`
2. `manifest.json`
3. `styles.css`
4. `pdf.worker.min.mjs`

可直接在 [Releases](https://github.com/Kangzhe-Peng/obsidian-inklayer/releases) 下载 `inklayer-0.1.0.zip` 解压至上述目录，然后在 Obsidian 设置中启用 `inklayer`。

### 从源码构建与测试

```bash
git clone https://github.com/Kangzhe-Peng/obsidian-inklayer.git
cd obsidian-inklayer
npm ci
npm run build      # 生成 main.js，并从本地 pdfjs-dist 复制 pdf.worker.min.mjs 且校验 SHA-256
npm test           # 运行单元测试（无在线识别 API Key 时，1 项联网集成测试自动跳过）
npm run lint
```

## 已知局限

- **压感校准非全自动**：点击 `Use sampled pressure range` 仅启用压感并填充输入区间 `[inputMin, inputMax]`，曲线形状、$\gamma$ 与平滑度仍需按个人手感微调。
- **缓存与内存边界**：页向量批次缓存目前未设置 LRU 容量硬上限，首次构建或失效需遍历文档；打开 PDF 时一次性读取完整文件字节，暂未实现超大 PDF 的流式按需加载。
- **测试边界**：所有单测基于 Mock 画布与确定性模型，移动端 GPU 合成表现、触控手感与输入法兼容性须以真机空白库验收为准。

## 许可与致谢

- 本项目延续上游 **InkedMark** 的 [MIT License](LICENSE)，完整保留原版权声明（`liqpil.com`）。
- 二次开发重构与新增代码版权归 **Kangzhe Peng** 所有，架构设计与验证由维护者主导，部分前端代码重构与测试编写借助 AI 编程工具辅助完成，详细声明见 [`NOTICE.md`](NOTICE.md)。