# 翻译与作文批改的输入体验

在内置浏览器中打开 [Google 翻译](https://translate.google.com/?sl=en&tl=zh-CN&op=translate)，输入 “The library opens at eight.”，等「图书馆八点开门。」出现。结果区此时提供听取与复制。按 ⌘⇧S 后原文框取得中文，焦点仍在原文，英文反译完成。语言交换的提示直接放在按钮上。[官方说明](https://support.google.com/translate/answer/6142478?hl=en&co=GENIE.Platform%3DDesktop)列出了结果操作。

[DeepL Write](https://www.deepl.com/en/write) 的原文编辑区可以直接输入。试写 “The library near my home open at eight. I enjoys reading there.”，右侧建议分别改为 opens、enjoy。输入焦点仍在左侧，修改标记、复制和用新文字替换原文此时才可用。两次试用均未登录。

项目用独立实例挂载实际翻译、作文工作台，复用项目主题和中文语言包。原文与译文取虚构数据，会话保存回调记录实际传入的字段。原生宿主事件桥缺失，未接在线模型，以下比较编辑、键盘与排版，不评价生成质量。

第一轮分别在 360 × 800、844 × 390、1200 × 740 操作。译文精修过程中向编辑框发送带输入法组合标志的 Esc 事件，三个视口均退回原译文。桌面有两个字数提示和两处翻译快捷键。作文空页重复说明输入与上传方式，填入示例后焦点落到页面。

## 译文精修

在原文 “The library opens at eight.” 后另起一行输入阅览室位置。加载两行中文译文，点击编辑，改写为「图书馆早上八点开放。」。窄屏从译文区更多菜单进入。三种宽度均保留组合输入期间的草稿，字数从 16 更新为 10，保存与取消留在译文标题行。编辑期间会暂停自动重译，禁用语言切换、主动重译与清空。

Ctrl + Enter 后，保存回调中的译文为刚才的修改。Ctrl + Shift + S 后，原文框显示新中文句子，焦点在原文。回归用例还覆盖 WebKit 的键码 229。这里发送的是组合输入事件，实体输入法候选窗和 iOS 软键盘仍需真机核对。

桌面折叠了重复的快捷键条、底部字数气泡和浮动评分框。评分留在正文下方，快捷键跟随各自按钮。前后截图的目标语言分别使用样本代码 zh 与 zh-CN，标签差异来自测试数据。

| 操作 | 调整前 | 调整后 |
| --- | --- | --- |
| 桌面阅读 | ![原先的两处字数](assets/writing-ux-20261219/base-full-translate.png) | ![字数并入译文标题](assets/writing-ux-20261219/end-full-translate.png) |
| 桌面精修 | ![保存位于底部](assets/writing-ux-20261219/base-full-translate-edit.png) | ![保存紧邻编辑内容](assets/writing-ux-20261219/end-full-translate-edit.png) |
| 360 宽，选词时按 Esc | ![退回最初两行](assets/writing-ux-20261219/base-phone-translate-ime.png) | ![保留新句与编辑态](assets/writing-ux-20261219/end-phone-translate-ime.png) |

## 清空与继续输入

手机全局操作菜单只保留偏好设置。复制、编辑、朗读和导出收在译文区，清空走原文区的确认。原先另一个菜单入口直接调用清空回调，这项由代码核对。320 × 568、844 × 390 和 1200 × 740 均实际点击了原文区清空，取消后保留两行英语，再次确认后清空，点中文示例返回「学而不思则罔，思而不学则殆。」。

下面两组是补测过程中同一视口的前后差异。窄屏确认临时让出字数与翻译按钮的位置。示例跟随输入区排版，小屏仅显示两种语言，避免绝对定位覆盖输入提示。

| 320 宽 | 补测发现 | 修正后 |
| --- | --- | --- |
| 清空确认 | ![确认盖住字数](assets/writing-ux-20261219/pre-320-ask.png) | ![确认与取消独占操作行](assets/writing-ux-20261219/compact-320-ask.png) |
| 清空后 | ![示例紧贴输入提示](assets/writing-ux-20261219/pre-320-blank.png) | ![两种语言示例并列](assets/writing-ux-20261219/compact-320-blank.png) |

## 作文与题目

空页可以直接从正文起笔，输入方式由占位文本说明。填入示例后，三个尺寸的活动控件均为「学生作文」。随后把正文换成两段英文，题目与正文仍分开。题目区去掉两层边框，图片操作与题目并排。在 844 × 390 横屏，展开题目后的正文区实测高 150 像素，可见标题与完整首段。多图上传与 OCR 尚未连原生宿主验证。

| 场景 | 调整前 | 调整后 |
| --- | --- | --- |
| 打开桌面作文 | ![重复空页指引](assets/writing-ux-20261219/base-full-essay.png) | ![直接输入正文](assets/writing-ux-20261219/end-full-essay.png) |
| 横屏填入示例 | ![仅剩标题](assets/writing-ux-20261219/base-short-essay-sample.png) | ![首段可见](assets/writing-ux-20261219/end-short-essay-sample.png) |
| 竖屏填入示例 | ![图片独占一排](assets/writing-ux-20261219/base-phone-essay-sample.png) | ![图片按钮在题目旁边](assets/writing-ux-20261219/end-phone-essay-sample.png) |

本组翻译与作文 24 个测试文件共 97 项通过。清空与示例布局调整后重跑翻译相关 55 项通过，已计入前述总数。修改文件 ESLint 无错误，原有 11 条警告涉及工作台事件绑定与 Hook 依赖。
