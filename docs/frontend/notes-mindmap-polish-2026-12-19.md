# 笔记和导图交互打磨记录

基线为 0.20.26。复用[笔记试记](notes-notion-ux-2026-12-18.md)和[光合作用导图](mindmap-xmind-mubu-ux-2026-12-19.md)的相同任务。以下记录区分代码、测试与实际界面证据。

## 第一轮改动

- 笔记编辑时保留选区，块菜单显示当前格式。手机按列表上下文提前缩进和移动。
- 导图手机标题栏提供同级、子级、换行和完成。剪切和复制区分身份，历史记录带回多选锚点。
- 双向导图与逻辑图使用文档顺序和整棵子树的叶数分配方向，手工固定优先。折叠、搜索临时展开和末尾追加普通分支不应重排旧分支。改变前面分支的结构仍可能重新平衡后续未指定方向的分支。
- 搜索只临时展示匹配路径，退出时若没有主动选择或改动则恢复原来的折叠、选区和焦点。
- 背诵时点开或路过不计分。用户明确选择记住或没记住才计分，本轮可改判，错项按节点合并。过去已经写入的历史分数保持原样。

## macOS 桌面验证

Electron 开发版使用独立数据目录。原测试文件打开时仍叫 New Mind Map，保存内容后文件列表显示「光合作用」。开发中一次热更新中断了首次撤销验证。以下搬移在代码停止变动后重测。

| 把「光反应」从「影响因素」移到中心 | 连续撤销两次 |
| --- | --- |
| ![根级光反应和子项](assets/notes-mindmap-polish-20261219/desktop-move.jpg) | ![恢复原父级与选框](assets/notes-mindmap-polish-20261219/desktop-undone.jpg) |

粘贴后原生焦点与选框都是「光反应」。撤销粘贴时焦点回到「光合作用」，撤销剪切时回到「光反应」。新图先显示折叠数和加号，展开时用减号表示收起。旧版对照见[搬移后的父级选框](assets/mindmap-comparison-20261219/ds-newparent.jpg)。

### 背诵与制卡

| [旧版点开即算错](assets/mindmap-comparison-20261219/ds-reveal.jpg) → 现在点开 ATP | 自评「没记住」 |
| --- | --- |
| ![1/6 未评级](assets/notes-mindmap-polish-20261219/desktop-ungraded.jpg) | ![出现一张候选](assets/notes-mindmap-polish-20261219/desktop-missed.jpg) |
| 改判「记住了」，候选消失 | 改回「没记住」，点击制卡 |
| ![选择记住了](assets/notes-mindmap-polish-20261219/desktop-remembered.jpg) | ![保存数量与目标牌组](assets/notes-mindmap-polish-20261219/desktop-saved.jpg) |

自评按钮始终留在右端。实际点击制卡后提示已保存 1 张卡片到「导图背诵 › 光合作用」。改判只会调整本轮计分与尚未保存的候选，已经保存的卡片不会被移除。

## Android 14 调试包

独立模拟器使用项目调试外壳和本轮重新构建的移动前端。通过镜像窗口发送硬件键盘事件，系统软键盘可见。此处保留实际英文界面。

| 输入列表后切换工具 | Tab 缩进 | Shift+Tab 恢复 |
| --- | --- | --- |
| ![切换操作组](assets/notes-mindmap-polish-20261219/android-bullet.jpg) | ![第二项缩进](assets/notes-mindmap-polish-20261219/android-indent.jpg) | ![第二项反缩进](assets/notes-mindmap-polish-20261219/android-outdent.jpg) |

输入短横线和空格进入列表。工具栏前区由文本样式切换成缩进和移动。上图是首次测试，Gboard 仍在联想时快速输入 a、回车、b，曾出现第一项空白、第二项为 ba。

复核时新建 lab 笔记，分步输入。光标在 a 右侧，按回车后第一项仍是 a，第二项显示空白占位。写 b，按 Tab 再按 Shift+Tab，只有 b 的层级改变。随后连续输入「回车、c、Tab」和另起列表输入「- 空格 a」「回车、b、Tab」均保留了正确顺序。一次紧接反缩进的双回车没有退出列表，单独按双回车可以退出。尚不能区分镜像转发、输入法联想和编辑器处理的影响，快速输入的这两种异常仍需真机复核。

### Gboard 打开后的导图连续录入

| 第一版复测，手机仍显示缩放条 | 修正后切换为标题工具 | 回车后输入第二项 |
| --- | --- | --- |
| ![第一版仍是桌面控制](assets/notes-mindmap-polish-20261219/android-atp.jpg) | ![同级、子级、换行、完成](assets/notes-mindmap-polish-20261219/android-v2atp.jpg) | ![独立的 atp 与 nadph 节点](assets/notes-mindmap-polish-20261219/android-v2siblings.jpg) |

第一版在模拟器接入鼠标时仍显示桌面控制，输入 atp、Return、na 得到 atpna。修正后优先识别手机平台，Gboard 结束联想后发出的非组合态换行会新建同级。第二版从[根主题选中态](assets/notes-mindmap-polish-20261219/android-v2root.jpg)开始，依次输入 atp、Return、nadph，回车时得到[第二个空节点](assets/notes-mindmap-polish-20261219/android-v2next.jpg)并可继续输入。硬件键盘的 Return 与手指敲软键盘的箭头需要分别验证。

## 同一场景内的位置恢复

| 搜索前选中实验设计 | 匹配气泡，显示祖先路径 | 按 Esc 返回 |
| --- | --- | --- |
| ![初始位置](assets/notes-mindmap-polish-20261219/desktop-before.jpg) | ![路径栏和长句](assets/notes-mindmap-polish-20261219/desktop-path.jpg) | ![原位置、折叠计数和焦点](assets/notes-mindmap-polish-20261219/desktop-restored.jpg) |

旧版[退出后仍展开](assets/mindmap-comparison-20261219/ds-search-exit.jpg)。本轮首次复测只恢复了树，焦点掉到页面。第二次焦点回去了，画布仍只看得到右半边。最终复测显示相同中心位置和缩放，系统焦点回到已选中的「实验设计」，收起计数为 8。搜索期间收起浮动格式条，避免压住路径。

## 笔记中的多处匹配

| ⌘⇧F 搜索「光反应」并展开本篇匹配 | 点击第二处 |
| --- | --- |
| ![两条独立上下文](assets/notes-mindmap-polish-20261219/desktop-matches.jpg) | ![正文 2/2](assets/notes-mindmap-polish-20261219/desktop-occurrence-jump.jpg) |

首次展开时列表符和高亮转义符曾混进摘要，已在第二轮清理。实测点击第二处，正文查找显示 2/2 并强调包含 ATP 的段落。预览按需读取已保存的 Markdown，编辑器优先按上下文重定位，找不到时按顺序回退。源码模式仍使用原查找。

## 直接点击操作

镜像窗口的指针输入不稳定，不能用它确认每一次手指点击。以下是独立加载真实 MindMapCanvas、启用手机平台设置后，在 360 × 480 CSS 像素的内置浏览器中逐项点击的结果。这个高度模拟键盘占用后剩下的空间。

| 选中 ATP 文本 | 点击同级、写 NADPH | 子级与换行 | 完成后回到选中态 |
| --- | --- | --- | --- |
| ![中文编辑条](assets/notes-mindmap-polish-20261219/web-start360.jpg) | ![两个节点](assets/notes-mindmap-polish-20261219/web-nadph360.jpg) | ![子节点内有两行](assets/notes-mindmap-polish-20261219/web-line.jpg) | ![工具回到选中态](assets/notes-mindmap-polish-20261219/web-done.jpg) |

按同级或[子级](assets/notes-mindmap-polish-20261219/web-child.jpg)后输入焦点在新节点，空节点不能继续创建空项。按「换行」再写「用于固碳」与「还原力」保存在同一个节点中。独立网页无法调用笔记的本地格式检查服务，笔记操作使用真实桌面客户端和 Android 包验证。

| 桌面输入 /列表，按下方向键 | 回车确认后连续写两条 |
| --- | --- |
| ![键盘高亮有序列表](assets/notes-mindmap-polish-20261219/desktop-slash-list.jpg) | ![自动编号并保留原段落](assets/notes-mindmap-polish-20261219/desktop-list.jpg) |

## 验收范围和取舍

| 场景 | 本轮依据 | 仍需注意 |
| --- | --- | --- |
| 自动命名 | 桌面文件列表保存后显示「光合作用」，重开保留。Host 在写入前核对原名，避免覆盖并发改名 | 默认名首次跟随有效根主题首行。手工输入与系统默认名及其编号完全相同的标题仍可能被识别为默认名 |
| 搬移和大纲 | 桌面实测剪切、粘贴和撤销。自动回归覆盖同图剪切保留身份、跨图生成新身份以及拖放落点 | 拖放位置用模拟几何验证。未用触屏长按跨层拖放，也未从历史卡片回跳到已移动节点 |
| 视觉与输入 | 桌面浅色和手机窄屏见上图。深色样式有自动化检查 | 未逐屏目测深色，未验证 iOS 真机、安卓真机软键盘与中文选词 |
| 工程检查 | 前端和 Host 类型检查、相关分组回归、Electron 下 SQLite 用例、移动前端构建通过 | Android 使用已有 0.20.25 调试外壳装配本轮前端。未跑全仓测试或正式发版构建 |

## 减少重复工具和容器

这轮沿用前次竞品实测中的学习任务。单独加载项目的笔记工作区、导图画布及格式面板，用虚构内容在隔离 Chromium 中检查普通和触屏视口。以下新图不含完整应用外壳，空页操作用占位回调，尚未在原生设备逐个复测跳转。

### 笔记空页与标题

[Notion 顶栏与标题](assets/notes-notion-20261218/notion-top.jpg)和[原笔记工作区](assets/notes-notion-20261218/ds-top.jpg)的差异集中在路径、标签和正文反复展示同一名称。嵌套笔记已有正文大标题时，路径保留可点击的父级，当前页继续提供无障碍语义。未打开文档时，将操作和最近文件放在单列中，去掉重复解释。目录展开只列实际访问记录，收起后可以按修改时间补足最近文件。

| 1100 像素宽 | 360 像素宽 |
| --- | --- |
| ![空页单列和右侧快捷键](assets/notes-mindmap-polish-20261219/isolated-empty1100.png) | ![窄屏空页，文件名过长省略](assets/notes-mindmap-polish-20261219/isolated-empty360.png) |

### 导图标题与颜色

参考 [Xmind 的选中工具](assets/mindmap-comparison-20261219/x-point.jpg)和[幕布的节点操作](assets/mindmap-comparison-20261219/mu-point.jpg)，把互斥的四个标题样式收进当前样式选择器，学习操作保留独立入口。弹出后四行左侧对齐，勾选标记在右侧。手机底部样式面板可以直接切换格式。

| 桌面选择器 | 手机选择器 |
| --- | --- |
| ![桌面选中光反应的样式菜单](assets/notes-mindmap-polish-20261219/isolated-map-picker1024.png) | ![窄屏菜单选中正文](assets/notes-mindmap-polish-20261219/isolated-map-picker360.png) |

| 360 宽早期面板 | 360 宽调整后 | 320 宽 | 430 宽 |
| --- | --- | --- | --- |
| ![部分样式和清除按钮单独换行](assets/notes-mindmap-polish-20261219/isolated-map-style-before360.png) | ![三组操作各占一行](assets/notes-mindmap-polish-20261219/isolated-map-style360.png) | ![小屏四列两行](assets/notes-mindmap-polish-20261219/isolated-map-style320.png) | ![宽手机上的八列](assets/notes-mindmap-polish-20261219/isolated-map-style430.png) |

360 × 800 的面板从 288 降到 220 像素，每个操作仍有 44 × 48 像素。352 像素宽时曾溢出 6 像素，调整滚动区域的外层间距后内容宽度和可见宽度都为 352。320 像素宽时选中节点「光反应」与面板相距 28 像素。320、352、360、430 像素宽和 760 × 370 横屏都操作了标题二、绿色文字、最后一枚高亮色与清除高亮。最窄屏幕和横屏需在面板内滚动查看高亮色。

[闪卡完整测试和 Anki 往返](flashcard-roundtrip-2026-12-19.md)包含导图题的桌面复习、手机横屏、双向卡和挖空卡编辑，以及实际导出文件。
