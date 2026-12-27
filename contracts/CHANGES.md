# IPC 变更

## 2026-12-27

会话目标可返回版本号 `revision`、续跑上限 `maxContinuations`、阻塞原因 `blockedReasonJson` 和当前进程的续跑授权 `armed`。编辑、暂停、恢复和清除命令可带上读取时的 `expectedGoalId` 和 `expectedRevision`，版本不符时拒绝写入。编辑命令可设置 0 至 20 次的续跑上限。旧调用方可省略新增参数。重启后可通过 `chat_v2_goal_resume` 重新授权仍处于 `active` 状态的目标。

## 2026-12-23

`qbank_submit_answer` 支持可选的 `request.immediate_practice`，将本次作答和本轮逐题练习进度一起保存。可传入 `expected_updated_at` 和 `expected_materials` 核对题目和共享材料版本。逐题练习草稿含可选的 `immediate_results`，全部答完后自动转为练习记录。`qbank_list_practices` 返回的练习记录可包含 `elapsed_seconds`，供列表展示每轮用时。

## 2026-12-22

新增 `office_document`。本机宿主按连接隔离 Office 会话，接受内存文件、视口、绘制、输入、幻灯放映和原格式导出请求。快照由调用方另存，不接受文件系统路径。请求与返回值见 `contracts/office-document.ts`。

## 2026-12-21

`update_ocr_engine_priority` 和 `remove_ocr_engine` 新增可选参数 `base`，分别接收编辑前的 OCR 引擎列表和打开确认框时的引擎条目。宿主保留其他窗口独立修改的开关和顺序，遇到排序冲突、目标已删除或被替换时返回 `Conflict`。省略该参数时保留原调用方式。

`test_ocr_engine` 的 `request.expected` 可传入测试时所见的模型名和可选服务商 ID。传入时宿主只向仍启用且匹配的 OCR 引擎发送图片，避免旧窗口误测已删除、停用或改绑的模型。

`get_available_ocr_models` 可在引擎条目上返回 `unavailable: true`，表示当前模型档案已停用或不再支持该用途。保留 OCR 开关原值，便于用户查看或关闭。

`save_vendor_configs`、`save_model_profiles` 和 `save_model_assignments` 新增可选参数 `base`，分别传入编辑前的服务商列表、模型档案列表或模型分配对象。宿主按条目 ID 和字段合并本次改动，保留其他窗口的无冲突修改。同一字段被改为不同值或待删除条目已被修改时返回 `Conflict`。省略 `base` 时沿用整表或整对象替换行为。快捷配置在首次保存模型档案和分配或重试时均可传入 `resumeVendor` 核对账号。此时若配置发生并发冲突，`details.code` 为 `byok_catalog_changed`，账号变更仍返回原有的 `Conflict`。`get_api_configurations` 对已配置的密钥和敏感请求头返回 `***`，原地址回存占位符时保留已有凭据。

`data_governance_list_quarantine` 返回的记录 ID 在 JavaScript 安全整数范围内仍为数字，超出范围时为十进制字符串。`data_governance_retry_quarantine` 和 `data_governance_discard_quarantine` 接受这两种表示。调用方应原样传回 ID，已舍入的数字会被拒绝。

`chat_v2_continue_message` 支持可选的 `streamRequestId`，会话和内容块事件回传该值。块事件也携带所属的 `streamGeneration`，会话终态事件通过 `lastBlockSequenceId` 标识最后一个块事件的序号。`chat_v2_cancel_stream` 可传入请求 ID 和代次限定要停止的流，省略时保留按会话停止的行为。

`chat_v2_has_active_stream` 默认仍返回布尔值。重挂监听时传入 `includeDetails: true`，有活动流则返回 `streamGeneration`，继续请求还会返回目标 `messageId` 和已选的 `variantId`。没有活动流时仍返回 `false`。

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
