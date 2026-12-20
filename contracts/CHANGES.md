# IPC 变更

## 2026-12-20

安卓通知接口补齐 `plugin:notification|open_settings` 和 `plugin:notification|dismiss_todo` 的声明。前者打开系统通知设置，后者要求传入以 `todo:` 开头的 `target`。

`review_plan_get_calendar_data` 支持可选的 `timezone`，供日历按设备所在时区统计复习记录。

`review_plan_process` 新增可选的 `expectedUpdatedAt` 和 `expectedQuestionUpdatedAt`。复习页面传入打开计划和题目时的版本，任一对象已变更或移除时返回 `REVIEW_CONFLICT`，不写本次评分。旧客户端可继续省略这两个参数。传入版本时，返回的计划附有下一轮评分间隔预览；本次评分同时修改了题目状态时一并返回可选的 `question_updated_at`。

`review_plan_get_stats` 返回可选的 `next_refresh_in_ms`，对应宿主下一次分钟级复习到期或本地跨日的剩余毫秒数，供仍在前台的页面刷新待复习数。

`data_governance_get_backup_list` 新增可选的 `anki_media_missing`。备份清单已记录卡片媒体缺失或无法读取时返回 `true`。未记录该状态的旧版归档省略此字段。

`save_model_profiles` 和 `save_model_assignments` 新增可选的 `resumeVendor`。快捷配置在失败后续接时由宿主核对服务商 ID、地址和当前密钥，失配返回 `Conflict`。条件不写入配置，普通保存不传。

## 2026-12-18

`fsrs_get_stats` 新增可选参数 `includeStreak`。传入 `true` 时返回 `currentStreak`，按最近 366 个学习日计算连续学习天数。省略该参数时，返回格式保持不变。

`list_anki_library_cards` 新增可选的 `importDocumentId`，限定到一次 APKG 导入。传入 `status: "studyable"` 可在分页前排除暂停卡。

## 2026-12-17

桌面主窗口新增 `desktop_control`，用于连接当前会话、响应选窗申请、检查权限、选择共享窗口、预览、接管、交还、撤销和停止。交还时可传入补充要求。命令不接受模型动作或可执行程序路径。网页和移动端不提供系统操作。
