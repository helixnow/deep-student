# 从教材导入到复习回看

**结论**　桌面端从空库导入教材，经本地 AI 解释、笔记回链、手动出题、翻面、原文核对和一次评分，重启后仍能通过全局搜索打开同一句原文。Android 上验证了本机阅读、选文制卡、复习和系统返回。两端用独立数据库。

最影响学习的三个问题都需要跨页面才能看见。选文显示在输入框里，发送时却被跳过。搜索显示正确的摘句，打开却跳到会话末尾。复习点出处，阅读器变了页，屏幕却停在原卡。解决这些问题后，还要验证主动评分才产生学习记录。

| 从原文提问 | 回看卡片出处 | Android 选文操作 |
| --- | --- | --- |
| ![本地回答](assets/learn-loop-1219/07-reply.jpg) | ![原句与返回入口](assets/learn-loop-1219/16-page.jpg) | ![双行操作](assets/learn-loop-1219/mob-full.jpg) |

使用[光合作用讲义](assets/learn-loop-1219/photosynthesis.pdf)。这份文件有 17 页，只有第 3、17 页出现 NADPH。前一页说光反应产生什么，后一页说它在卡尔文循环中的作用。若问「哪种物质提供还原力」，回到第 3 页仍然算定位错误。

## 五条实测路线

| 学习任务 | 对照时特别留意 |
| --- | --- |
| [读教材、查找与批注](learn-pdf-1219.md) | 预览和 PDF.js 如何摆放页码、命中原句、前后项与批注动作。旋转屏幕后，正文还在不在眼前 |
| [带着摘录问 AI](learn-chat-1219.md) | 提问之前、发送之后、查看答案时，能否认出附的是哪个页面 |
| [找回上次学到的内容](learn-search-1219.md) | 键盘和单手触控找到同一个结果后，能否接着读 |
| [从复习卡回看资料](learn-source-1219.md) | Anki 打开编辑器再回来，卡片与评分怎样保留。用 202 张首行相同的卡排查误跳 |
| [Android 初次上手](learn-android-1219.md) | 不预先告知路径，观察首启、入口、窄屏和横屏、单击与系统返回 |

## 实验条件

沿用 0.20.26 之后的本地主目录改进与九项子应用整合提交 2244c81e1。在独立分支组合为 11bbe33bc。仅复制当前未提交源码和相关测试，保留原主目录。每项研究各有 Git 工作树和运行实例。使用系统已装依赖，测试数据与开发端口分开。所有样本均为虚构学习内容。

## 首次桌面实测发现选文没有送到模型

macOS Electron，1200 × 750，主机与本地存储均为项目真实实现。用项目自带的 Electron 测试入口启动，隔离所有用户目录。文件选择框由测试驱动返回此次讲义文件，随后走应用正常导入。通过本机 LM Studio 在回环地址运行 Qwen 3.5 9B，通过应用的配置保存命令接入本地服务。

| 从空库导入 | 小写查找的第二处 | 带着原句选操作 |
| --- | --- | --- |
| ![资料库导入](assets/learn-loop-1219/before-library.jpg) | ![第 17 页](assets/learn-loop-1219/before-find.jpg) | ![选文](assets/learn-loop-1219/before-selection.jpg) |

| 已附上文件第 17 页 | 模型表示没有收到讲义 |
| --- | --- |
| ![提问](assets/learn-loop-1219/before-ask.jpg) | ![未收到材料](assets/learn-loop-1219/before-missing.jpg) |

给出文件名和页码的附件在发送时触发「1 个资源解析失败，已跳过」。独立数据库中能读到原文与 page:17，主机记录显示 vfs_get_resource 被 /metadata 多余字段拒绝。selectionKind 和 locator 已存在于选文数据的 source 中，又被放到了元数据顶层。修正两处选文写入，并让回读旧资源也只传约定字段，原始数据库保持不变。

同一选文另存笔记后，通过 notes_get 读到了完整原句和带第 17 页与原句的 pdfref 链接。笔记写入与聊天传递分别记录。

## 旧选文的独立复测

保持原先创建的资料和选文，关闭并重启 Electron。只更换主机读取代码，打开同一 PDF，重新选中「NADPH 为卡尔文循环提供还原力。」并提同一个问题。发送前重新读取旧资源成功。两次 chat_v2_send_message 的实际请求中，前者没有选文，后者的 selection 块带有原句、page:17 和 PDF 引用。模型识别出 NADPH，标出第 17 页。这里核对资料传递和落点，不用生成的记忆提示评价知识准确性。

| 同一句话重新询问 | 收到带页码的回答 | 阅读器原先停在第 3 页，点回答回到第 17 页 |
| --- | --- | --- |
| ![重提问题](assets/learn-loop-1219/old-ask.jpg) | ![本地模型实际回答](assets/learn-loop-1219/saved-snapshot-answer.jpg) | ![第 17 页与左上角返回第 3 页](assets/learn-loop-1219/citation-test.jpg) |

## 转为复习题

![原版把摘录同时预填到正反面](assets/learn-loop-1219/before-quick-card.jpg)

原先的「快速闪卡」可以直接入队，但这道题翻面前就能看到 NADPH 和它的作用。明确的术语与定义保留两面预填，普通句子只放在背面，光标在问题框。另区分入库和入队，避免在队列服务失败时提示已经入队、诱导重复创建。队列失败仅做了隔离测试。

## 打开过的 PDF 仍然可能看不见

| 翻面前 | 旧版背面 | 点「查看出处」后 |
| --- | --- | --- |
| ![原题](assets/learn-loop-1219/original-front.jpg) | ![链接编码挤占答案区](assets/learn-loop-1219/original-back.jpg) | ![阅读器仍在后台](assets/learn-loop-1219/original-return.jpg) |

同一张卡在库中含有第 17 页锚点，原始背面还带着导出用的 Markdown。旧版显示四行编码后的回链。翻面后点「更多 → 查看出处」，后台仍挂载的 PDF 阅读器接受了定位，屏幕上却仍然是卡片。改动把来源显示与原始存储分开，复习背面提供可直接点击的页码，唤起已挂载的阅读器时先激活它所在的窗口。

## 第一次整合时用旧卡复测

先恢复原有四个窗口，令阅读器停在第 3 页。旧数据库是 1 张到期、0 次评分。翻面后，原先的编码链接收拢成左下角的 p.17。先聚焦它按回车，回到闪卡后再在更多菜单内按回车。两次最上层窗口均从闪卡变为文件预览，评分计数仍为 0，卡面没有重新开始。

| 旧卡新显示 | 打开出处，仍有一处错误 |
| --- | --- |
| ![旧卡背面仅留答案和页码入口](assets/learn-loop-1219/old-back-clean.jpg) | ![原句高亮，左上却写返回第17页](assets/learn-loop-1219/old-source-return.jpg) |

注意第二张图左上角。当时已在 17 页，仍提示「返回第 17 页」。卡片定位绕过了阅读历史。复用通用跳页后，再点返回应落到之前阅读的第 3 页。增加回归用例时还遇到无文件名的预览在初始化遮挡制卡框时报错。该字段本来就是可选的，缺失时现在沿用默认牌组名。这一项只在组件层验证。

## Android 实操补充一 · AnkiDroid

在首启专项交接的 Android 14 Pixel 6 模拟器，1080 × 2400、480 dpi（360 × 800 dp），使用 [AnkiDroid 2.25.3 的 arm64 安装包](https://github.com/ankidroid/Anki-Android/releases/tag/v2.25.3)。通过 ADB 发送触摸、键入、系统返回并截屏。仅使用此虚构资料环境，选择本地开始并允许管理模拟器内文件，不同步。在默认牌组手填一张普通卡，问题是「哪种分子提供还原力」，答案 NADPH。

| 第一次打开 | 独立权限页 | 还没有卡时 | 展开加号 | 填写两面 |
| --- | --- | --- | --- | --- |
| ![开始或同步](assets/learn-loop-1219/anki-welcome.jpg) | ![本机权限](assets/learn-loop-1219/anki-first.jpg) | ![空卡库](assets/learn-loop-1219/anki-empty.jpg) | ![菜单](assets/learn-loop-1219/anki-add.jpg) | ![输入法展开](assets/learn-loop-1219/anki-typing.jpg) |

| 1 张到期 | 正面 | 答案 | 更多 | 查看字段 | 系统返回 |
| --- | --- | --- | --- | --- | --- |
| ![牌组](assets/learn-loop-1219/anki-deck.jpg) | ![题干](assets/learn-loop-1219/anki-q.jpg) | ![两行评分](assets/learn-loop-1219/anki-answer.jpg) | ![编辑笔记](assets/learn-loop-1219/anki-menu.jpg) | ![字段](assets/learn-loop-1219/anki-note.jpg) | ![保留答案](assets/learn-loop-1219/anki-return.jpg) |

AnkiDroid 的空页用一行话指向右下角加号。加号展开后，「Add」刚好还在原来手指的位置。键盘占去屏幕下方近四成，顶栏对勾始终可点。翻面后题干仍在，只加一条横线和答案。底部整行「Show answer」原地分成四等份，间隔在上、难度在下，红绿蓝用来区分选项。进入 Edit note 后按一次系统返回，答案和四个间隔都还在。这个操作验证的是查看底层内容再继续评分，AnkiDroid 此卡没有绑定 PDF。我们保留独立的文件窗口与笔记，回看时同样需要保护原卡、原面、未评分状态。

## Android 实操补充二 · Obsidian

同一台模拟器安装 [Obsidian 1.12.7](https://github.com/obsidianmd/obsidian-releases/releases/tag/v1.12.7)，打开本机 StudyLab 目录，仅复制桌面搜索实验的两篇虚构笔记。第一次点底部放大镜，输入小写 nadph，只见「Enter to create」。这个入口侧重文件名。打开左侧栏，底部 Files 切成 Search，再输入同一串字母才找到正文。

| 选择库 | 主界面 | 底部放大镜输入 nadph | 左侧文件列表 | 切换搜索范围 |
| --- | --- | --- | --- | --- |
| ![本地库位置](assets/learn-loop-1219/obs-choose.jpg) | ![首屏](assets/learn-loop-1219/obs-fresh.jpg) | ![未匹配文件名](assets/learn-loop-1219/obs-key.jpg) | ![只有两份文件](assets/learn-loop-1219/obs-sidebar.jpg) | ![Files 和 Search](assets/learn-loop-1219/obs-areas.jpg) |

| 键盘展开仍有两个片段 | 选第二项落到观察 17 |
| --- | --- |
| ![两处命中](assets/learn-loop-1219/obs-hits.jpg) | ![正文保留上下段并高亮](assets/learn-loop-1219/obs-open.jpg) |

标题只占一行，下面两处用黄底强调同一个词，前后短语能区分「光反应产生什么」和「为循环提供还原力」。触摸第二条后，键盘消失，目标句位于屏幕中间，能看到第 12 至 22 段。对 Deep Student 的启发是明确告诉用户能搜到消息正文，每条结果可单独选中，最后核对落点和相邻段落。对新手来说，给资料量很少的人保留入口同样重要。

## Android 实操补充三 · 从讲义直接选文

在首启专项的第三个调试包，点资料库文件进入第 17 页，长按 NADPH。此处 WebView 113 在模拟器内没有按触屏样式排布。竖排字难以辨认，系统的 Translate、Copy、Share 横跨按钮。拉动右手柄扩大选区后，又出现桌面式的剪切菜单，快速闪卡难以找到。首启和单击打开正常并不能说明能继续学习。

| 开到第 17 页 | 只长按首词 | 拉动手柄后 |
| --- | --- | --- |
| ![原始讲义](assets/learn-loop-1219/mob-before-file.jpg) | ![竖排字和系统选词气泡互相遮挡](assets/learn-loop-1219/mob-before-select.jpg) | ![应用又弹出剪切和复制](assets/learn-loop-1219/mob-extended.jpg) |

### 只修排版仍不够

先改成两行四列，取消手机上拖去导图的鼠标操作。第一行图标却被顶栏挡住。更意外的是，长按起点和调整手柄会产生两次不同的菜单事件。调试版 WebView 的第一条指向文字 span，类型为 touch，第二条指向外面的滚动区域，类型变为 mouse。调整后根据是否确有本阅读器的文字选区来区分，保留系统菜单与手柄，工具条按顶栏高度留白。

| 第一版布局 | 在模拟器临时修正后制卡 | 提交后在阅读器改到第 3 页 |
| --- | --- | --- |
| ![第一行被挡住](assets/learn-loop-1219/mob-bar.jpg) | ![来源 P.17 与手填问题](assets/learn-loop-1219/mob-card-probe.jpg) | ![当前读到第 3 页](assets/learn-loop-1219/mobile-p3.jpg) |

| 手机正面 | 背面 | 按 p.17 之后仍在原位 |
| --- | --- | --- |
| ![显示答案](assets/learn-loop-1219/mobile-q.jpg) | ![四档评分和页码](assets/learn-loop-1219/mobile-a.jpg) | ![已按过入口但仍看不到原文](assets/learn-loop-1219/mobile-anchor-probe.jpg) |

第一版整合后，普通卡片来源已能打开资料库。但直接从 PDF 选文产生的卡使用单独的定位链接。按 p.17 后，后台输入框读到 17，阅读器左边缘仍在 x = 361，整个屏幕才 360 宽。手机现在让文本定位也走原有的资料库导航，并传回复习入口。区域遮挡卡有矩形定位，保留原路径，这轮未验证它的手机回跳。

### 整合后在旧数据上检查

在 360 × 800 dp Android 上覆盖安装，应用回到对话页。经左上角打开抽屉，右上有搜索，资料库和闪卡在底部。点闪卡开始复习，依次点显示答案、p.17。第一次加载较慢，在加载画面之后确认标题、原句和页号。一次系统返回后保持背面，仍为「已评 0 · 剩 1」。第二次打开抓到了金色高亮。返回后选「简单」，只评分一张。

| 空会话入口 | 恢复旧卡 | 初次加载 | 正文 | 系统返回 | 再次查看 | 主动评分 |
| --- | --- | --- | --- | --- | --- | --- |
| ![抽屉已有放大镜](assets/learn-loop-1219/mobile-index.jpg) | ![旧题](assets/learn-loop-1219/mobile-legacy-card.jpg) | ![等待读取](assets/learn-loop-1219/mobile-legacy-open.jpg) | ![正确页](assets/learn-loop-1219/mobile-legacy-page.jpg) | ![恢复未评分背面](assets/learn-loop-1219/mobile-legacy-back.jpg) | ![暖启动可见高亮](assets/learn-loop-1219/mobile-warm.jpg) | ![仅评分一次](assets/learn-loop-1219/mobile-rated.jpg) |

| 文件列表 | 全选两项 | 第一次系统返回 |
| --- | --- | --- |
| ![单击可打开](assets/learn-loop-1219/mobile-file-grid.jpg) | ![两项均选中](assets/learn-loop-1219/mobile-all.jpg) | ![留在当前目录并清空选中](assets/learn-loop-1219/mobile-clear.jpg) |

第一次系统返回会清空所选，两项都留在库中。此时再按一次系统返回，回到之前的闪卡今日页。网格中的英文长文件名在窄列里仍然会从词中间断行，列表视图更容易核对全名。

### 手机新建一张不同的题

同一讲义，先长按 NADPH，再将手柄拖到句末。调试版网页里读到的完整选区是「NADPH 为卡尔文循环提供还原力。」。八个动作在屏幕上半部排成两行，未被系统菜单盖住。触摸右下角快速闪卡，正面有输入焦点，背面已有原句。使用模拟器英文键盘输入新问题，第一次收起键盘后创建。手动切回第 3 页再去复习，避免把沿用阅读进度当成正确定位。

| 长按一个词 | 选到句号 | 自动打开键盘 | 收起键盘看到提交 | 第 3 页与入队通知 |
| --- | --- | --- | --- | --- |
| ![原生气泡保留](assets/learn-loop-1219/mob-final-word.jpg) | ![拖选完整句子](assets/learn-loop-1219/mob-full.jpg) | ![初版键盘下方隐藏提交](assets/learn-loop-1219/mob-keyboard.jpg) | ![问题和摘录分开](assets/learn-loop-1219/mob-fill.jpg) | ![切至第三页](assets/learn-loop-1219/mob-original3.jpg) |

| 一张新卡 | 题面 | 揭开答案 | 返回背面 | 点良好 |
| --- | --- | --- | --- | --- |
| ![下一张](assets/learn-loop-1219/mob-due.jpg) | ![题面](assets/learn-loop-1219/mob-question.jpg) | ![页码与四档评分](assets/learn-loop-1219/mob-answer.jpg) | ![尚未评分](assets/learn-loop-1219/mob-back.jpg) | ![良好后安排约十分钟](assets/learn-loop-1219/mob-good.jpg) |

点 p.17 后首次截图处于资料库过场，系统返回时仍是未评分背面。点「良好」后卡片进入约 10 分钟的学习间隔，项目会提前展示。再次翻开后专门等到阅读器稳定，核对「卡尔文循环的还原阶段」、NADPH 原句、页码 17 和「返回第 3 页」。再按阅读器返回和 Android 系统返回，各自恢复之前的阅读位置与卡片背面。上一张卡的撤销条和该卡的四个评分没有互相覆盖。

| 重新打开出处 | 返回之前读的那一页 | 一次系统返回 |
| --- | --- | --- |
| ![第十七页正文](assets/learn-loop-1219/mob-after-source.jpg) | ![光反应的产物](assets/learn-loop-1219/mob-jumpback.jpg) | ![已评一张，仍在同一题的答案面](assets/learn-loop-1219/mob-review-return.jpg) |

### 最终 APK 复验

第一轮键盘展开后，「创建闪卡」在面板下方。以 AnkiDroid 保存操作始终可见为参照，手机对话框现在使用可用的阅读区高度，操作区贴在表单底部。很矮的横屏保留滚动，避免遮住输入框。

重新安装代码版本 b0bb70049 的调试包。这次只选一个词 NADPH，输入 Name the reducing agent。问题、答案、创建按钮和键盘同时可见。直接按创建，收到入队通知，页面关联从 2 张变成 3 张。页码框清空后输入 3、再清空输入 17，读到目标段落，没有再次出现旧版的范围警告。

| 键盘展开时能直接确认 | 已入队且第 17 页有 3 张关联卡 | 清空再输入 17 |
| --- | --- | --- |
| ![键盘展开时能直接确认](assets/learn-loop-1219/mob-typing-final.jpg) | ![已入队且第 17 页有 3 张关联卡](assets/learn-loop-1219/mob-created-final.jpg) | ![清空再输入 17](assets/learn-loop-1219/mobile-input17.jpg) |

从第 3 页进入复习。新题背面只有 NADPH，点左下角 p.17 重新读到整句，按 Android 返回保留旧题、背面和「已评 0 · 剩 2」。第一次跨页落点正确，截图时没有捕获高亮；再次打开时拍到单词高亮。Android 的「每一次跳转都能看到瞬时高亮」还没有验证。

| 新题 | 词语答案 | 跨页回看 | 系统返回 | 再次打开时高亮 |
| --- | --- | --- | --- | --- |
| ![新题](assets/learn-loop-1219/mob-latest-q.jpg) | ![词语答案](assets/learn-loop-1219/mob-latest-a.jpg) | ![跨页回看](assets/learn-loop-1219/mob-latest-source.jpg) | ![系统返回](assets/learn-loop-1219/mob-latest-back.jpg) | ![再次打开时高亮](assets/learn-loop-1219/mob-latest-glow.jpg) |

## 桌面整合验收

新建隔离用户目录。从首启开始，选择本机模型，按正常入口打开资料库。文件选择框由宿主测试驱动提供同一份 PDF。除模型设置、原生文件选择器和只读核对外，操作经过界面。桌面样本与 Android 样本分开，没有互相同步。

### 1 · 找对讲义中的句子

| 空资料库 | 17 页讲义自动打开 |
| --- | --- |
| ![空资料库](assets/learn-loop-1219/01-library.jpg) | ![17 页讲义自动打开](assets/learn-loop-1219/02-first.jpg) |

| 第一次命中只讲产物 | 展开两处原句 | 选第 17 页的结果 |
| --- | --- | --- |
| ![第一次命中只讲产物](assets/learn-loop-1219/03-hits.jpg) | ![展开两处原句](assets/learn-loop-1219/03-options.jpg) | ![选第 17 页的结果](assets/learn-loop-1219/04-found.jpg) |

### 2 · 将原句交给模型再核对出处

选取完整原句，添加到聊天。发送前后均可见页码。模型答出 NADPH 和页码。先返回文件预览改至 3，再切回对话，通过键盘操作回答的页码，正文回到 17。本次对话中的记忆类比没有经过科学准确性评审。

| 选文工具 | 发送前的选段 |
| --- | --- |
| ![选文工具](assets/learn-loop-1219/05-selection.jpg) | ![发送前的选段](assets/learn-loop-1219/06-question.jpg) |

| 本机模型回答 | 键盘打开回答出处 |
| --- | --- |
| ![本机模型回答](assets/learn-loop-1219/07-reply.jpg) | ![键盘打开回答出处](assets/learn-loop-1219/08-citation.jpg) |

### 3 · 独立保存一篇摘录笔记

回到讲义，选中同一句话，点「保存为笔记 → 保存到此处」。通过资料库双击新笔记，应用读回的正文里有摘录和关联到原文件的第 17 页链接。阅读器先停在第 3 页，点击笔记底部的来源，看到第 17 页原句高亮。

| 保存到资料库 | 双击查看摘录 | 点来源后原句高亮 |
| --- | --- | --- |
| ![保存到资料库](assets/learn-loop-1219/09-note.jpg) | ![双击查看摘录](assets/learn-loop-1219/10-note.jpg) | ![点来源后原句高亮](assets/learn-loop-1219/10-return.jpg) |

### 4 · 现场出一道可以自测的题

从原文选区点「快速闪卡」。普通句子的正面初始为空，背面是摘录。填入「卡尔文循环中，哪种物质提供还原力？」后提交。到期队列返回一张新卡，出处带有原文件、页码 17 和选中文字。这里验证手填问题的本地制卡，未使用 AI 批量生成题库。

| 正面空白 | 写出自己的问题 | 创建并入队 |
| --- | --- | --- |
| ![正面空白](assets/learn-loop-1219/11-compose.jpg) | ![写出自己的问题](assets/learn-loop-1219/12-card.jpg) | ![创建并入队](assets/learn-loop-1219/13-saved.jpg) |

### 5 · 回看与评分分开核对

再次主动让阅读器停在第 3 页。由闪卡开始复习，空格翻面。点 p.17，预览浮到最上层，完整原句标金，左上是「返回第 3 页」。点击该按钮，正文为「光反应产生 ATP 和 NADPH。」。这时点击 Dock 上有数字角标的闪卡，仍是本题背面，评分数为 0。

| 正面没有答案 | 左下角有出处 |
| --- | --- |
| ![正面没有答案](assets/learn-loop-1219/14-front.jpg) | ![左下角有出处](assets/learn-loop-1219/15-back.jpg) |

| 前台第 17 页原句 | 阅读器返回第 3 页 |
| --- | --- |
| ![前台第 17 页原句](assets/learn-loop-1219/16-page.jpg) | ![阅读器返回第 3 页](assets/learn-loop-1219/17-previous.jpg) |

| 从 Dock 回到评分前状态 | 按 3 评为良好 |
| --- | --- |
| ![从 Dock 回到评分前状态](assets/learn-loop-1219/18-resume.jpg) | ![按 3 评为良好](assets/learn-loop-1219/19-rated.jpg) |

主动按数字 3 后，应用显示进入学习阶段。关掉应用直接只读核对该隔离库，1 张卡，只有 1 条评分，等级 3，状态从 0 到 1，下次时间比本次晚 600 秒。FSRS 允许学习队列提前展示，所以仍能见到题面。没有修改系统时间模拟隔日复习。

### 6 · 跨过重启，再次找回

学习完成后在闪卡界面按 ⌘K，输入 nadph。同一个词搜到笔记、卡片和聊天。早期版本会把 PDF 链接参数和 Markdown 粗体符号显示在摘要中。键盘选中聊天确实跳到了答案。修正后从新进程的空白桌面重复，未点击「恢复上次桌面」，答案、页码和摘要均能辨认。

| 改前摘要露出内部编码 | 第一次进入命中消息 |
| --- | --- |
| ![改前摘要露出内部编码](assets/learn-loop-1219/20-search.jpg) | ![第一次进入命中消息](assets/learn-loop-1219/21-hit.jpg) |

| 重启后出现三条可读结果 | 两次向下再按回车 |
| --- | --- |
| ![重启后出现三条可读结果](assets/learn-loop-1219/22-clean.jpg) | ![两次向下再按回车](assets/learn-loop-1219/23-chat.jpg) |

| 在回答里按回车并排打开原文 |
| --- |
| ![在回答里按回车并排打开原文](assets/learn-loop-1219/24-cold.jpg) |

重启后仍读到 1 篇笔记，回链里保留原句、页码和文件标识。再关掉应用后，评分日志仍只有同一条，宿主测试记录的页面异常和被阻止的意外网络请求均为空。

## 覆盖与边界

- 首轮完整闭环在五个专项整合后的桌面构建执行。最后一次调整移动制卡面板和全局搜索摘要后，再构建桌面端，复测了重启、搜索、消息定位和冷启动打开 PDF。Android 调试包单独重建并覆盖安装，验证了键盘、选文创建、复习与返回。
- 类型检查覆盖前端、宿主和移动工程。专项测试数量见各篇记录，存在交叉，不直接相加。另有一条经典界面的导航契约检查发现打开整个会话时多传了空参数，保留旧单参数调用后，导航相关 30 项通过。没有跑整个仓库的所有端到端套件。
- 移动端覆盖 Android 14 模拟器与触屏视口，未验证实体设备、iOS、中文输入法、云同步及跨日到期。Android 首次体验由代理按任务实操，不能代替真实新生的用户研究。
- 后续值得单独验证的是矩形遮挡卡在手机上的回跳、横屏找回长对话时输入区挤占正文、断网提示遮住菜单，以及何种首页入口最能帮助学习者继续上次阅读。
