# IPC 变更

## 2026-12-18

`fsrs_get_stats` 新增可选参数 `includeStreak`。传入 `true` 时返回 `currentStreak`，按最近 366 个学习日计算连续学习天数。省略该参数时，返回格式保持不变。

`list_anki_library_cards` 新增可选的 `importDocumentId`，限定到一次 APKG 导入。传入 `status: "studyable"` 可在分页前排除暂停卡。

## 2026-12-17

桌面主窗口新增 `desktop_control`，用于连接当前会话、响应选窗申请、检查权限、选择共享窗口、预览、接管、交还、撤销和停止。交还时可传入补充要求。命令不接受模型动作或可执行程序路径。网页和移动端不提供系统操作。
