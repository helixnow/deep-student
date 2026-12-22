# Third-Party Licenses | 第三方许可证

本文件说明 DeepStudent 的第三方许可证策略与重点依赖。`scripts/licenses/generate-third-party-notices.mjs` 将组件清单、版权声明、许可证及原生组件的源码获取方式写入 `resources/legal/THIRD_PARTY_NOTICES.txt`。Electron 将其复制到安装包 `resources/licenses/`，开发期由 Vite 提供给前端。原生引擎的完整第三方声明与源码材料保留在对应平台包中。

The component inventory, license notices and source locations are generated in `resources/legal/THIRD_PARTY_NOTICES.txt`. Electron copies the file to `resources/licenses/`. The platform-specific engine package also carries its original third-party notices and source materials.

> 更新时间 / Updated 2026-12-22

---

## 许可证合规声明

DeepStudent 采用 **AGPL-3.0-or-later** 许可证。第三方组件保留各自的授权条款。`npm run licenses:check` 核对组件清单、声明和已安装原生包的完整性，并检查项目禁止引入的许可类型。商业发行或变更分发方式时，应逐项核对实际交付的组件、修改内容和源码提供方式。

- **MIT / Apache-2.0 / ISC / BSD-2-Clause / BSD-3-Clause / Zlib**：宽松许可证，允许在 AGPL-3.0 项目中使用，随包保留原版权声明与许可证文本
- **MPL-2.0**：弱 Copyleft，修改文件需开源（本项目使用 `dompurify` 未修改源码，且优先选用其双许可中的 Apache-2.0 选项）
- **复合与双许可（`OR` / `AND`）**：如 `jszip`（`MIT OR GPL-3.0-or-later` 采用 MIT）、`pako`（`MIT AND Zlib` 同时保留两份声明）

---

## NPM 生产依赖与原生 N-API 绑定

> 生成命令 / Command: `npm run licenses:generate`
> 校验命令 / Check: `npm run licenses:check`
> 前端产物包清单收集：`npm run licenses:frontend-packages`（写入 `resources/legal/frontend-bundle-packages.json`）

生成器离线读取根目录 `package-lock.json`、`mobile/package-lock.json` 和前端构建清单，收集发行包中各组件的 `LICENSE` / `COPYING` / `NOTICE` / `COPYRIGHT` 文件，覆盖单独授权的 SDK 和嵌套依赖。

| 分类 | 代表性依赖 | 许可证 / 合规说明 |
| :--- | :--- | :--- |
| 运行时与外壳 | `electron`、`@capacitor/core` / `android` / `ios`、`@deepseek-ai/cordis` | MIT / Apache-2.0 |
| 存储与原生 N-API | `better-sqlite3`、`@sqlite.org/sqlite-wasm`、`@lancedb/lancedb`、`apache-arrow`、`@napi-rs/keyring`、`@node-rs/argon2`、`koffi` | MIT / Apache-2.0 / Public Domain（SQLite） |
| 文档与渲染引擎 | `@embedpdf/pdfium`、`pdfjs-dist`、`pdf-lib`、`docx`、`docx-preview`、`exceljs`、`pptxgenjs`、`@univerjs/*` | Apache-2.0 / BSD-3-Clause / MIT |
| 桌面 Office 引擎 | `@deepseek-ai/libreoffice-kit@0.2.5` 及其平台包 `0.2.4` | MPL-2.0，SDK 和引擎内的第三方组件分别保留原许可 |
| 前端框架与编辑器 | `react`、`zustand`、`@milkdown/*`、`prosemirror-*`、`@codemirror/*`、`katex`、`mermaid`、`echarts`、`@xyflow/react`、`framer-motion` | MIT / Apache-2.0 |
| 安全与压缩 | `dompurify`、`@noble/ciphers`、`@noble/hashes`、`jszip`、`pako`、`tar`、`@bokuweb/zstd-wasm` | Apache-2.0 / MIT / Zlib |

---

## 桌面 Office 引擎的源码与许可

适配器 [LibreOffice Kit 0.2.5](https://github.com/deepseek-ai/dsh-libreoffice-kit/tree/103dba4b8ac104f1fed096b6adc534057419f56a) 的源码对应上游标签 `libreoffice-kit-v0.2.5`，位于 `packages/entry` 和 `packages/frame-forwarding`。npm 包保留根目录的 `LICENSE`、`NOTICE`、SDK 的 `frame-forwarding/LICENSE` 以及 `frame-forwarding/src/win-delay-load.LICENSE`。这些文件的内容也收录在总声明中。

原生平台包使用 [LibreOffice Core 26.8.0.3](https://github.com/LibreOffice/core/tree/bce0998afefdbc355585ca324285661a2170ba77)。需要获取对应源码时，可下载上述版本的 Core，再从适用的 `@deepseek-ai/libreoffice-kit-<target>@0.2.4` 包取得补丁和构建材料。以 Apple Silicon 为例，运行 `npm pack @deepseek-ai/libreoffice-kit-darwin-arm64@0.2.4` 并解开归档。其他目标可将 `darwin-arm64` 替换为 `darwin-x64`、`win32-arm64`、`win32-x64`、`linux-arm64-glibc` 或 `linux-x64-glibc`。

| 平台包内路径 | 内容 |
| --- | --- |
| `prebuilds.json` | 引擎版本、上游源码提交、文件和许可证清单 |
| `sources/core-source.json`、`sources/core.json` | 上游版本和本次构建配置 |
| `sources/core-changes.patch`、`sources/engine/native/patches/` | 合并补丁与分项补丁 |
| `sources/engine/`、`sources/scripts/` | 原生实现和构建脚本 |
| `licenses/` | `LibreOffice-MPL-2.0.txt`、`LibreOffice-third-party.html`、`DeepSeek-Harness-MIT.txt` 和平台适用的 `webgpu/` 声明 |

桌面版资源目录下的 `app.asar.unpacked/node_modules/@deepseek-ai/libreoffice-kit-<target>/` 保留该平台的 `licenses/` 和 `sources/` 原件。根据 [MPL 2.0 第 3 节](https://www.mozilla.org/en-US/MPL/2.0/#responsibilities)，发行方应向接收者说明如何取得受该许可约束的源码及修改，并保留相应声明。更换引擎或自行修改受许可约束的文件后，需同步更新源码获取说明和实际提供的文件。

---

## 预编译 WASI-WASM 与二进制资源

自 `v0.20.x` 退役 Tauri / Rust 桌面后端后，本地构建不再依赖 Rust 工具链；部分跨平台高性能原语以预编译 WASI-WASM 模块随包分发，其完整上游组件与许可证清单记录在 `resources/legal/f7-native-wasm-components.json` 中并自动合入 `resources/legal/THIRD_PARTY_NOTICES.txt`：

- **`f7-native-wasm.wasm`（`wasm32-wasip1`）**：包含文档解析（`docx-rs`、`calamine`）、音频解码（`symphonia`）、Starlark 沙箱与 `fsrs-rs`（BSD-3-Clause，FSRS-6 记忆模型与参数优化器）等组件，其许可证全文均已合并入 `resources/legal/THIRD_PARTY_NOTICES.txt`。
- **`@embedpdf/pdfium`**：Chromium PDFium 运行时（BSD-3-Clause / MIT 及静态链接组件各自许可证），随 npm 生产依赖与法律通知一并交付。
- **PDF.js Worker**：构建时从 `node_modules/pdfjs-dist/build/pdf.worker.min.mjs` 打包输出（Apache-2.0）。

---

## 发布校验

- `npm run licenses:frontend-packages`：扫描前端构建产物并更新 `resources/legal/frontend-bundle-packages.json`。
- `npm run licenses:generate`：离线读取根仓库与 `mobile/` 锁文件及 `resources/legal/f7-native-wasm-components.json`，生成确定性的 `resources/legal/THIRD_PARTY_NOTICES.txt`。
- `npm run licenses:check`：校验锁文件 SHA-256、禁止许可证（含源码 SPDX `GPL-2.0-only` 扫描）、Electron 打包资源映射与通知完整性。
- `npm run typecheck` / `npm run typecheck:host`：分别执行前端与 Host TypeScript 类型检查。
- 应用内「设置 → 关于 → 开源项目致谢」可直接查看项目 AGPL-3.0 协议全文与第三方许可证全文。
