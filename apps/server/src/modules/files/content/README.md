# 文件内容读取

`readFileContent({ path, parameters, model }, context)` 是共用路径入口。
`path` 支持工作区路径（包括 `/.uploads/`、LocalFilesystem 和 AgentFS 挂载）及 HTTP(S) URL；
本地路径的访问权限由 `context.filesystem` 决定。已有字节数据的调用方可用
`parseFileContent({ data, fileName, mimeType? }, { parameters, model, signal }, dependencies)`，
知识库目前复用此入口。

```ts
const result = await readFileContent(
  {
    path: 'report.pdf',
    parameters: { pdf_pages: '1-3,5' },
    model: { reference: 'provider/model', modalitiesInput: ['text', 'image'] },
  },
  { filesystem, signal, resolveOcr, transcribe },
);
// result.text / format / images? / sheets? / warnings?，以及路径、MIME、大小等元信息。
```

`model` 表示当前消费内容的模型及其输入能力。OCR 和语音转写通过依赖注入，
复用应用已有的供应商设置；`read_file` 和 `extract` 使用同一套 OCR / ASR 解析逻辑。
两者优先使用「读取文件」工具指定的 OCR 模型，再用系统默认模型。两处都留空时使用 `PP-OCRv6_tiny`。两处均可选择下列本地模型。

| 规格   | 普通文字识别      | 文档解析                    |
| ------ | ----------------- | --------------------------- |
| tiny   | `PP-OCRv6_tiny`   | `PP-OCRv6-structure_tiny`   |
| small  | `PP-OCRv6_small`  | `PP-OCRv6-structure_small`  |
| medium | `PP-OCRv6_medium` | `PP-OCRv6-structure_medium` |

本地模型使用 `paddleocr` 和 `onnxruntime-node` 在独立的服务端子进程中执行 CPU 推理。`read_file` 和 `extract` 共用一个串行队列和已加载的模型。中止或超时会终止正在处理该任务的子进程，子进程异常退出后，下一项任务会启动新进程。

六个内置模型均在 OCR 前将大图等比缩小到最长边 2200 像素，小图保持原尺寸。输入上限为 6400 万像素，超出时跳过本地 OCR 并提示原因。若抽取模型无法直接看图，此时 `extract` 返回错误。PDF 单页渲染的最长边同样限制为 2200 像素。
首次使用某一规格时下载 PaddlePaddle 官方 ONNX 模型包，校验 SHA-256 并缓存到 `$XDG_CACHE_HOME/paddleocr`（默认 `~/.cache/paddleocr`）。可用 `PADDLEOCR_MODEL_DIR` 指定持久化目录，也可提前放入对应的 `PP-OCRv6_{tiny,small,medium}_{det,rec}_onnx_infer.tar` 和所需附加模型包以离线使用。PDF 输出按原页码组织。

选择任一文档解析模型后，`read_file` 和 `extract` 自动使用 `PaddleStructureService` 解析图片及所选 PDF 页面，输出带标题、正文和 HTML 表格的 Markdown。即使 PDF 已有文字层，也会渲染所选页来分析版面。仍可使用 `pdf_pages` 选择页码或用 `image_zoom` 裁剪图片。
文档解析模型复用同规格的文字检测与识别权重。三种规格共用版面模型 `PP-DocLayout_plus-L_onnx_infer.tar` 和表格模型 `SLANet_plus_onnx_infer.tar`，首次使用时按需下载。离线部署时需在所选规格的两个 OCR 模型包之外准备这两个文件。未加载独立的表格分类、单元格检测、公式或印章模型。

`transcribe(data, signal)` 接收原始音视频字节，工具层注入的实现负责音频规范化并调用已有 ASR 服务。

| 文件                                             | 结果                                                                   | 动态参数                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| UTF-8 文本、Markdown、HTML、CSV、JSON 等平面文件 | 原文本，保留 BOM、换行及空白                                           | 无                                                                                            |
| WAV、MP3、M4A、OGG、AAC、FLAC 等音频             | STT 文本                                                               | 无                                                                                            |
| 图片                                             | OCR 文本；当前模型支持图片时同时返回 `images`，含 base64、MIME、文件名 | `image_base64: false` 可关闭图片附带；`image_zoom: { x, y, w, h, scale? }` 裁剪放大           |
| PDF                                              | Markdown，本地文字识别模型优先使用完整的文字层                         | `pdf_pages: "1-3,5"` 或页码数组                                                               |
| DOCX、ODT、RTF、EPUB 等                          | Markdown                                                               | 无                                                                                            |
| XLSX、ODS                                        | 工作表样例 Markdown，附原始行列坐标、工作表大小和样例范围              | `excel_sheet`: 名称或从 1 开始的序号；`excel_range: "A1:D20"`；`excel_rows`: 正整数或 `"all"` |
| PPTX、ODP                                        | 按幻灯片组织的 Markdown                                                | `ppt_slides: "1-3,5"` 或页码数组                                                              |
| MP4、MOV、AVI、MKV、WebM 等视频                  | 音轨 STT 文本，不分析画面                                              | 无                                                                                            |

共用层没有字符数和行数裁剪。Excel 默认取每张表前 20 个非空行，`sheets[].sampled`
明确标记样例；指定 `excel_rows: "all"` 读取所选范围全部数据。
`extract` 和知识库默认指定全量，`read_file` 默认样例。
本地文字识别模型先检查所选 PDF 页的文字层，任一页没有可读文字时执行本地识别。文档解析模型和远程模型优先 OCR。`encoding` 不影响 PDF 解析。OCR 配置不可用、识别报错或返回空文字时，所有调用方（包括 `extract`）均回退到本地文字层，并保留安全提示。用户中止和整体超时不触发兜底。
PDF 本地文字提取使用 PDF.js 及其随包提供的 CMap、标准字体资源，支持未嵌入字体的中文发票；输出带页码标题的文字，不保证恢复 OCR 的表格布局。
若 OCR 接口不支持页码选择，先在内存中提取所选 PDF 页面再上传；本地文字兜底仍使用原始 PDF 和相同页码范围。
PDF 页码统一放在 `parameters.pdf_pages`，`read_file` 不再提供顶层 `page_ranges`。

### 多模态图片

`read_file` 按当前对话模型、`extract` 按抽取模型处理随附图片。两者仅对视觉模型使用的副本做自动处理，保留完整画面，不裁剪、不分块、不放大小图。OCR 仍接收处理前的文件。关闭图片附带或使用纯文本模型时，会跳过多模态处理。

项目统一将单张图片限制为 **8,294,400 像素**（3840 × 2160 的面积），宽高按原比例计算。模型另有更严限制时，以更严的限制为准。

- [DeepSeek](https://api-docs.deepseek.com/zh-cn/guides/vision/) 单图最长边 8192 像素，未知模型也用此上限。每次工具调用只附一张图片。若下游请求合并了 15 张及以上图片，DeepSeek 会将单边限制降至 4096 像素。
- [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B/blob/main/preprocessor_config.json) 的图像处理器使用 16,777,216 像素上限，工具按更小的项目上限处理长图，不将面积上限误作固定边长。
- [OpenAI](https://developers.openai.com/api/docs/guides/images-vision#model-sizing-behavior) 按默认 `detail=auto` 处理。GPT-4o、4.1、5.1 的长边上限为 2048，短边上限为 768。GPT-4.1-mini、5.2 的长边上限为 2048。GPT-5.4 最长边 2048，且至多使用 2500 个 32 × 32 像素块。GPT-5.5 最长边 6000，GPT-5.6 和 GPT-6 系列按 65535 处理。模型匹配依据为引用中的模型 ID，代理自定义别名可能使用通用上限。

尺寸合规且不超过 **5 MiB** 的图片原样传递。超过限制时先等比缩放，PNG/GIF 优先尝试无损编码。仍超过 5 MiB 时，按实际编码大小调整 JPEG 或透明 WebP 的质量，必要时再等比缩小。大小按 Base64 编码前的字节数计算。需要重新编码的动图只取第一帧并提示。

返回的 MIME、大小和尺寸与实际附图一致。`read_file` 将尺寸变化、压缩和本地 OCR 的处理情况写入 `warnings`。`extract` 将提示作为独立文本发送给抽取模型，聊天工具详情通过 `data-extract-image` 单独展示，原有 JSON 输出不变。

### 手动指定区域

仅显式传入 `parameters.image_zoom: { x: 100, y: 80, w: 300, h: 200, scale: 2 }` 时才会
裁剪并放大指定区域。`x/y` 是从左上角 `(0, 0)` 开始的原始像素坐标（不应用 EXIF 旋转），
`w/h` 是区域像素宽高，`scale` 默认 2；区域必须完全位于原图内。
先生成所选区域的 PNG（动图取第一帧），OCR 读取该区域，随附图片再按上述限制处理。
原文件不会被修改；`image_base64: false` 仍可只取区域 OCR 文本。
指定区域时原图最多 4000 万像素，区域输出最多 1600 万像素。
区域放大使用 Sharp 在内存中完成，支持 PNG/JPEG/WebP/GIF/TIFF；BMP、JP2 需先转换为 PNG/JPEG。

### 工具输出

`read_file` 单次返回最多 100,000 字符，`offset` / `limit` 在转换后的文本上生效；
`nextOffset` 用于继续读取。极长单行无法通过行偏移恢复时会明确提示拆分文件。
PDF 元信息包含原文件的 `totalPages` 和 `selectedPages`（从 1 开始的原始页码），
不受 OCR 服务上传前选页或工具输出行范围截取影响；无法在本地读取页数时保留警告，不编造页码。
`textSource` 区分 `ocr` 与 PDF 本地文字层 `pdf-text`。
`read_file.toModelOutput` 将路径、元信息、正文、各条警告及截断提示分别输出为独立的 text 块；
元信息包含文件大小（字节）、图片长宽（像素）、PDF 总页数/所选原始页码及返回文本行范围。
OCR 正文单独用 `<ocr-content>` / `</ocr-content>` 包裹，其他来源正文不使用该标签，图片仍作为独立多模态块附在末尾。
原始工具返回值的 `content` 保留正文和图片，供前端直接渲染；通过 `exec` 获取的仍是此原始对象。
`extract` 超过 1,000,000 字符时报错，不会基于静默裁剪后的来源抽取。
这些预算和知识库分块限制均在调用层。

共用层保留输入、解压和解析安全限制：文件最多 200 MB，解压最多 64 MB / 5,000 条目，
解析器报告不完整内容时失败而非返回静默截断的文本。
中止信号会立即停止等待并传递到解析器、下载、OCR 和 ASR。
扫描 PDF 需要可用的 OCR；图片未配置 OCR 时仅在当前模型支持图片输入的情况下返回图片，
并附明确的 OCR 缺失提示。原始多模态图片支持 PNG/JPEG/GIF/WebP，其他支持的图片格式使用 OCR。
`read_file` 设置内部选项 `skipOcrErrors: true`：OCR 未配置、不可用或识别报错时跳过，
PDF 继续读取本地文字层，图片在当前模型支持时附带图片（指定区域时返回处理后的图片）；没有可读内容时返回元信息和明确提示。
回退提示通过 `warnings` 返回，不包含供应商原始错误。用户中止和工具整体超时仍立即停止。
图片的其他调用方保留远程 OCR 的错误处理；本地 OCR 失败时，支持图片输入的模型可直接读取图片。
旧版 DOC/XLS/PPT 需先转换为新版 Office 或 PDF。
