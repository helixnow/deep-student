# Third-Party Licenses | 第三方许可证

本文件说明 DeepStudent（`v0.20.x` Electron / Capacitor / WebUI & PWA / Cordis 4 架构）的第三方许可证策略与重点依赖。随发行包交付的完整组件清单、版权声明与许可证全文由 `scripts/licenses/generate-third-party-notices.mjs` 生成至 `resources/legal/THIRD_PARTY_NOTICES.txt`（唯一权威路径；Electron 打包时复制到安装包 `resources/licenses/`，开发期由 Vite 提供给前端）。

This file describes DeepStudent's third-party licensing policy and notable dependencies (`v0.20.x` Electron / Capacitor / WebUI & PWA / Cordis 4 architecture). The complete component inventory, copyright notices, and license texts distributed with releases are generated at `resources/legal/THIRD_PARTY_NOTICES.txt` (single authoritative path, copied into `resources/licenses/` by Electron packaging and served by Vite in development).

> 更新时间 / Updated: 2026-12-06

---

## 许可证合规声明

DeepStudent 采用 **AGPL-3.0-or-later** 许可证。所有随发行包交付的第三方依赖均与该许可证兼容，并由 `npm run licenses:check` 持续门禁校验（禁止引入 `GPL-2.0-only`、`SSPL`、`BUSL`、`Commons-Clause` 或未授权专有依赖）：

- **MIT / Apache-2.0 / ISC / BSD-2-Clause / BSD-3-Clause / Zlib**：宽松许可证，允许在 AGPL-3.0 项目中使用，随包保留原版权声明与许可证文本
- **MPL-2.0**：弱 Copyleft，修改文件需开源（本项目使用 `dompurify` 未修改源码，且优先选用其双许可中的 Apache-2.0 选项）
- **复合与双许可（`OR` / `AND`）**：如 `jszip`（`MIT OR GPL-3.0-or-later` 采用 MIT）、`pako`（`MIT AND Zlib` 同时保留两份声明）

---

## NPM 生产依赖与原生 N-API 绑定

> 生成命令 / Command: `npm run licenses:generate`
> 校验命令 / Check: `npm run licenses:check`
> 前端产物包清单收集：`npm run licenses:frontend-packages`（写入 `resources/legal/frontend-bundle-packages.json`）

生成器离线读取根目录 `package-lock.json` 与 `mobile/package-lock.json` 中实际随发行包交付的运行时依赖闭包，排除纯开发期工具（如 `eslint`、`playwright`、`vitest`、`sharp` 等 devDependency），并自动收集各包内的 `LICENSE` / `COPYING` / `NOTICE` / `COPYRIGHT` 文件。

| 分类 | 代表性依赖 | 许可证 / 合规说明 |
| :--- | :--- | :--- |
| 运行时与外壳 | `electron`、`@capacitor/core` / `android` / `ios`、`@deepseek-ai/cordis` | MIT / Apache-2.0 |
| 存储与原生 N-API | `better-sqlite3`、`@sqlite.org/sqlite-wasm`、`@lancedb/lancedb`、`apache-arrow`、`@napi-rs/keyring`、`@node-rs/argon2`、`koffi` | MIT / Apache-2.0 / Public Domain（SQLite） |
| 文档与渲染引擎 | `@embedpdf/pdfium`、`pdfjs-dist`、`pdf-lib`、`docx`、`docx-preview`、`exceljs`、`pptxgenjs`、`@univerjs/*` | Apache-2.0 / BSD-3-Clause / MIT |
| 前端框架与编辑器 | `react`、`zustand`、`@milkdown/*`、`prosemirror-*`、`@codemirror/*`、`katex`、`mermaid`、`echarts`、`@xyflow/react`、`framer-motion` | MIT / Apache-2.0 |
| 安全与压缩 | `dompurify`、`@noble/ciphers`、`@noble/hashes`、`jszip`、`pako`、`tar`、`@bokuweb/zstd-wasm` | Apache-2.0 / MIT / Zlib |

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
