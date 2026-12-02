import type { SkillDefinition } from '../types';

export const mediaToolsSkill: SkillDefinition = {
  id: 'media-tools',
  name: 'media-tools',
  description:
    '导入 B 站网课链接（支持多 P 分集、b23.tv 短链、手机分享文案与字幕拉取），或使用应用受管 ASR 模型把附件音频转写为可追溯的任务 artifact。',
  version: '1.1.0',
  author: 'Deep Student',
  priority: 8,
  location: 'builtin',
  sourcePath: 'builtin://media-tools',
  isBuiltin: true,
  disableAutoInvoke: false,
  skillType: 'standalone',
  content: `# 媒体处理与网课链接导入

## B 站网课链接（首选直接导链接，无需学习者先下载视频）
- 当学习者发来 B 站视频地址（含 \`?p=N\` 多 P 分集）、\`b23.tv\` 分享短链、手机分享文案或裸 \`BV\` 号时：
  1. 需要先确认标题、总分 P 列表、时长或字幕可用性时，调用 \`builtin-media_bilibili_probe\`（只读）。
  2. 需要加入当前学习空间/资料库以便播放、检索字幕、记笔记、制卡或出题时，调用 \`builtin-media_bilibili_add\`（默认 \`allow_without_subtitle: true\`，未配置 \`folder_id\` 时自动落位到当前学习空间根目录）。
- 严格按真实回执汇报：
  - \`subtitleImported: true\` 时，可直接用 \`builtin-unified_search\` / \`builtin-resource_read\` 基于字幕检索作答，并用回执中的 \`citationFormat\`（\`[媒体@{fileId}:mm:ss]\`）标注可点击时间戳。
  - \`subtitleImported: false\`（如 \`subtitleState: "login_required"\` 或 \`"none_confirmed"\`）时，说明视频条目已加入「音视频」可直接播放，同时如实提示需在「音视频」页扫码登录 B 站获取字幕或手动导入字幕后才能按时间检索，严禁编造课程内容。

## 本地音频与受管 ASR 转写
- 先用 \`builtin-media_capabilities\` 查询受管运行时能力。
- 两种寻址方式二选一传给 \`builtin-media_transcribe\`：
  1. \`source: { "resourceId": "file_xxx" }\` —— 直接转写会话附件 / 资源库音频文件（VFS 附件 ID，注入占位文本中会给出）；
  2. 用 \`builtin-attachment_stage\` 获得附件的 TaskObjectHandle 后，把该 handle 作为 \`source\` 传入。
- 转写会把音频发送到 capability 指明的外部 ASR 提供商，并把结果写入任务 artifact；复用设置中的语音输入 ASR，不安装依赖、不修改系统环境。
- 仅接受经文件签名确认的 MP3、WAV、OGG、FLAC、M4A（MP4 audio 品牌容器）、ADTS AAC；不信任 TaskObjectHandle 声明的 mediaType 来判定容器内容。
- WMA（ASF 容器）明确不支持，工具会返回具体原因；请提示用户转换为 MP3/WAV/M4A。
- 视频音轨提取只有在 capability 明确 available=true 时可用；否则工具返回结构化 unsupported，禁止假装已提取或调用系统 ffmpeg。
`,
  embeddedTools: [
    {
      name: 'builtin-media_capabilities',
      description: '查询受管音频转写与视频音轨提取能力、支持格式和配置要求；不修改任何环境。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'builtin-media_transcribe',
      description:
        '把 VFS 附件或 stage/授权文件送外部 ASR 转写，写入 Markdown transcript artifact。仅接受签名确认的 MP3/WAV/OGG/FLAC/M4A/AAC；缺 ASR 配置、视频容器或 WMA 返回明确 unavailable/unsupported 原因。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['source'],
        properties: {
          source: {
            type: 'object',
            description:
              '三选一：{ "resourceId": "file_xxx" }、TaskObjectHandle、或含 objectHandle 的 attachment_stage 结果。',
          },
          language: { type: 'string', description: '语言提示。' },
          prompt: { type: 'string', description: 'ASR 上下文提示。' },
        },
      },
    },
    {
      name: 'builtin-media_bilibili_probe',
      description:
        '只读探测 B 站视频链接、b23.tv 短链、分享文案或 BV 号，返回标题、UP 主、分 P 列表、时长、是否已入库及字幕轨状态（available / login_required / none_confirmed）。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: {
          input: {
            type: 'string',
            description: 'B 站视频页 URL（可带 ?p=N）、b23.tv 分享短链、手机端分享文案或 BV/av 号。',
          },
          page: {
            type: 'integer',
            minimum: 1,
            description: '可选分 P 序号（1-based）；省略时自动使用 URL 中的 ?p=N 或第 1 P。',
          },
        },
      },
    },
    {
      name: 'builtin-media_bilibili_add',
      description:
        '将 B 站网课链接（支持 ?p=N 指定分 P、b23.tv 短链、分享文案或 BV 号）导入资料库与当前学习空间，自动拉取可用字幕并建立索引；无公开字幕时仍可保存可播放链接条目并如实返回 subtitleState。',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: {
          input: {
            type: 'string',
            description: 'B 站视频页 URL（可带 ?p=N）、b23.tv 分享短链、手机端分享文案或 BV/av 号。',
          },
          page: {
            type: 'integer',
            minimum: 1,
            description: '可选分 P 序号（1-based）；省略时自动解析 URL 中的 ?p=N 或默认第 1 P。',
          },
          lan: {
            type: 'string',
            description: '可选首选字幕语言代码（如 zh-CN、ai-zh）；省略时自动选择最佳中文字幕轨。',
          },
          folder_id: {
            type: 'string',
            description: '可选目标文件夹 ID；省略时默认放入当前学习空间根目录。',
          },
          space_id: {
            type: 'string',
            description: '可选目标学习空间 ID；省略时默认跟随当前对话所属学习空间。',
          },
          allow_without_subtitle: {
            type: 'boolean',
            description: '当无公开字幕或需登录获取字幕时是否仍保存可播放链接条目（默认 true）。',
          },
        },
      },
    },
  ],
};
