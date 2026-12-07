import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';
import reactHooks from 'eslint-plugin-react-hooks';
import noNativeButton from './scripts/lint/eslint-rules/no-native-button.js';
import noArbitraryFontSize from './scripts/lint/eslint-rules/no-arbitrary-font-size.js';
import coarseTouchTarget from './scripts/lint/eslint-rules/coarse-touch-target.js';
import noLegacyTooltip from './scripts/lint/eslint-rules/no-legacy-tooltip.js';
import noHardcodedColor from './scripts/lint/eslint-rules/no-hardcoded-color.js';
import noArbitraryZIndex from './scripts/lint/eslint-rules/no-arbitrary-z-index.js';
import noUntypedCommandThrow from './scripts/lint/eslint-rules/no-untyped-command-throw.js';
import { readFileSync } from 'node:fs';

// App 壳层：src/App.tsx 及从其中搬出的模块，App.tsx 专属护栏同样覆盖这些文件
const appShellSourceFiles = JSON.parse(
  readFileSync(new URL('./scripts/lint/app-shell-sources.json', import.meta.url), 'utf-8')
).files;

export default tseslint.config(
  // 基础 JS 推荐配置
  js.configs.recommended,
  // TypeScript 推荐配置
  ...tseslint.configs.recommended,
  // 全局配置
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx,jsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.es2021
      }
    },
    plugins: {
      'ds-components': {
        rules: {
          'no-native-button': noNativeButton,
          'no-arbitrary-font-size': noArbitraryFontSize,
          'coarse-touch-target': coarseTouchTarget,
          'no-legacy-tooltip': noLegacyTooltip,
          'no-hardcoded-color': noHardcodedColor,
          'no-arbitrary-z-index': noArbitraryZIndex
        }
      },
      'react-hooks': reactHooks
    },
    rules: {
      // React Hooks 正确性检查：rules-of-hooks 违规是真实 bug 来源，直接 error；
      // exhaustive-deps 历史欠账较多，先 warn 逐步清理（与 no-console 同策略）。
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      // 空 catch 是本代码库的既有降级风格（try { … } catch {}），允许；
      // 其余空块（if/finally/loop）仍然报错。
      'no-empty': ['error', { allowEmptyCatch: true }],

      // ============================================================
      // 前端组件与界面规范检查规则
      // 参见: docs/CODE_STYLE.md 与 docs/frontend/README.md
      // ============================================================

      // 1. 禁止使用 shadcn Button - 必须使用 DsButton
      // 2. Tooltip 的统一入口由 ds-components/no-legacy-tooltip 负责
      //    （唯一实现 = @/components/ui/shad/Tooltip；CommonTooltip 仅对存量豁免）
      'no-restricted-imports': ['error', {
        paths: [
          // === Button 相关 ===
          {
            name: '@/components/ui/shad/Button',
            message: '禁止使用 shadcn Button。请使用 DsButton (@/components/ui/DsButton)。参见 docs/frontend/README.md 规范。'
          },
          {
            name: '@/components/ui/button',
            importNames: ['Button'],
            message: '禁止使用 shadcn Button。请使用 DsButton (@/components/ui/DsButton)。参见 docs/frontend/README.md 规范。'
          }
        ],
        patterns: [
          // Button 模式匹配（相对路径导入）
          {
            group: ['**/shad/Button', '**/shad/Button.tsx'],
            message: '禁止使用 shadcn Button。请使用 DsButton (@/components/ui/DsButton)。参见 docs/frontend/README.md 规范。'
          }
        ]
      }],

      // 4. 禁止使用 window.alert - 必须使用统一通知系统
      'no-alert': 'error',

      // 5. 跨模块事件监听应通过集中注册（@/events / useEventRegistry）
      // 全仓历史欠账先 warn；已迁移文件（如 App.tsx）在下方单独升为 error。
      'no-restricted-syntax': [
        'warn',
        {
          selector: "CallExpression[callee.property.name='addEventListener'][callee.object.name=/^(window|document)$/]",
          message: '禁止裸 window/document.addEventListener。请使用 @/events（dispatchAppEvent / useAppEvent / addAppEventListener）或 useEventRegistry。参见 docs/CODE_STYLE.md。'
        }
      ],

      // 6. 禁止使用原生 <button> 元素 - 必须使用 DsButton（设为 warn 便于逐步修复）
      'ds-components/no-native-button': 'warn',

      // 6.1 禁止 text-[Npx] 硬编码字号（不参与 --font-size-scale 缩放）。
      // 全仓约 950 处历史欠账，先 warn；共享 UI 基元目录（src/components/ui/**）
      // 已清零，在下方单独升为 error，防止按钮/对话框配方再退化。
      'ds-components/no-arbitrary-font-size': 'warn',

      // 6.2 coarse 触控目标必须走体系组件（DsButton / shad 原语 /
      // min-h-[var(--touch-target-size)]），拦截业务组件里新增的
      // [@media(pointer:coarse)]:!min-h-11 散点覆盖与裸 after:-inset 扩区。
      // 存量散点较多，先 warn（白名单见 eslint-rules/coarse-touch-target.allowlist.json，
      // 登记 WRAP-UP/ROUND-81~90 的有意折衷）；按目录逐步放量升 error
      // （chat 输入条 input-bar 已在下方单独升为 error），清完存量后全局升 error。
      'ds-components/coarse-touch-target': 'warn',

      // 6.3 Tooltip 只允许一个实现入口：@/components/ui/shad/Tooltip。
      // CommonTooltip 已退化为该实现的迁移适配层，新代码一律不得新增引用；
      // 存量调用点按文件豁免（eslint-rules/common-tooltip.allowlist.json），
      // 改完一个文件就从白名单删一条，迁完即可删除该表与本规则。
      'ds-components/no-legacy-tooltip': 'error',

      // 6.4 JSX className/style 禁止硬编码颜色（#fff / rgba() / bg-[#…]），
      // 必须走主题 token 或 hsl(var(--x))；6.5 禁止 z-[N] 与 style zIndex 数字，
      // 层级走 Z_INDEX（src/config/zIndex.ts）/ z-modal 等 token 类。
      // 存量先 warn，由 scripts/check-lint-ratchet.mjs 按 (规则, 模块) 冻结只减不增。
      'ds-components/no-hardcoded-color': 'warn',
      'ds-components/no-arbitrary-z-index': 'warn',

      // 禁用与 TypeScript 不兼容的规则（TypeScript 已处理）
      'no-undef': 'off',
      'no-unused-vars': 'off',

      // 7. 生产代码禁止 console.log（warn/error 允许，用于日志诊断）
      // 设为 warn 以便逐步清理 1142 处历史 console.log
      'no-console': ['warn', { allow: ['warn', 'error'] }]
    }
  },

  // ============================================================
  // 例外配置：允许在特定目录使用受限组件
  // ============================================================
  
  // 调试面板插件目录（允许使用 shadcn Button 和原生组件，见 docs/frontend/README.md）
  {
    files: ['src/debug-panel/plugins/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': 'off',
      'ds-components/no-native-button': 'off',
      'ds-components/no-hardcoded-color': 'off',
      'ds-components/no-arbitrary-z-index': 'off'
    }
  },

  // 开发调试组件目录（与调试面板同等对待）
  {
    files: ['src/components/dev/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': 'off',
      'ds-components/no-native-button': 'off',
      'ds-components/no-hardcoded-color': 'off',
      'ds-components/no-arbitrary-z-index': 'off'
    }
  },

  // 共享 UI 基元（按钮/对话框/侧边栏配方）：字号必须走 token 类，
  // 这里是字号缩放闭环的上游，退化一次就会扩散到全部消费方。
  // coarse-touch-target 在这里整目录关闭：体系层（DsButton/DsDialog/shad
  // Select/Sheet/Slider/SegmentedControl…）正是 coarse 44px 命中的集中实现处，
  // [@media(pointer:coarse)]:!min-h-11 / after:-inset 在此目录是"体系本体"而非散点。
  {
    files: ['src/components/ui/**/*.{ts,tsx}'],
    rules: {
      'ds-components/no-arbitrary-font-size': 'error',
      'ds-components/coarse-touch-target': 'off'
    }
  },

  // 放量目录：chat 输入条（input-bar）。移动端触控整改的核心热区，
  // coarse-touch-target 由全局 warn 升为 error，拦截新增散点覆盖回流；
  // 全局其余目录仍 warn。注意保持本块位于测试文件 override 之前，
  // 使 input-bar 下的 *.test.* / __tests__ 仍沿用整体关闭策略。
  {
    files: ['src/features/chat/components/input-bar/**/*.{js,jsx,ts,tsx}'],
    rules: {
      'ds-components/coarse-touch-target': 'error'
    }
  },

  // 事件监听白名单：registry 实现与调试/底层模块可直接绑定原生事件
  {
    files: [
      'src/debug-panel/**/*.{ts,tsx}',
      'src/components/dev/**/*.{ts,tsx}',
      'src/chat-v2/dev/**/*.{ts,tsx}',
      'src/dev/**/*.{ts,tsx}',
      'src/events/**/*.{ts,tsx}',
      'src/app-events/**/*.{ts,tsx}',
      'src/hooks/useEventRegistry.ts',
      'src/mcp-debug/**/*.{ts,tsx}',
      'src/utils/testBridge.ts',
      'src/utils/testSnapshot.ts',
      'src/main.tsx'
    ],
    rules: {
      'no-restricted-syntax': 'off'
    }
  },

  // 已迁移壳层：禁止再引入裸 window/document listener
  {
    files: appShellSourceFiles,
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='addEventListener'][callee.object.name=/^(window|document)$/]",
          message: 'App.tsx 已迁移至 @/events / useEventRegistry，禁止新增裸 window/document.addEventListener。参见 docs/CODE_STYLE.md。'
        }
      ]
    }
  },

  // 示例文件和测试文件
  {
    files: [
      'src/**/*.example.{ts,tsx}',
      'src/**/*.test.{ts,tsx}',
      'src/**/__tests__/**/*.{ts,tsx}',
      'tests/**/*.{ts,tsx}'
    ],
    rules: {
      'ds-components/no-native-button': 'off',
      // 契约/源码测试会把 coarse 类字符串当断言样本引用（如
      // pdfMobilePanelTabs.source.test.ts），不是散点使用，关闭。
      'ds-components/coarse-touch-target': 'off',
      // 测试与示例文件会把 CommonTooltip 当被测对象/用法样本引用，
      // 不是新增业务调用点，关闭（迁移欠账只登记在 allowlist 的业务文件上）。
      'ds-components/no-legacy-tooltip': 'off',
      // 契约测试会把颜色/层级字面量当断言样本，不是散点使用，关闭。
      'ds-components/no-hardcoded-color': 'off',
      'ds-components/no-arbitrary-z-index': 'off'
    }
  },

  // shad 组件库源文件本身（定义文件需要使用原生元素）
  {
    files: [
      'src/components/ui/shad/**/*.{ts,tsx}',
      'src/promptkit/**/*.{ts,tsx}'
    ],
    rules: {
      'no-restricted-imports': 'off',
      'ds-components/no-native-button': 'off',
      'ds-components/no-hardcoded-color': 'off',
      'ds-components/no-arbitrary-z-index': 'off'
    }
  },

  // DsButton、SimpleTooltip 和 CommonTooltip 组件本身
  {
    files: [
      'src/components/ui/DsButton.tsx',
      'src/components/ui/SimpleTooltip.tsx',
      'src/components/shared/CommonTooltip.tsx'
    ],
    rules: {
      'ds-components/no-native-button': 'off',
      // 适配层本体就是 CommonTooltip 的定义处，必须能引用自己。
      'ds-components/no-legacy-tooltip': 'off'
    }
  },

  // ============================================================
  // Feature module boundary enforcement
  // ============================================================
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    plugins: {
      boundaries
    },
    settings: {
      'boundaries/elements': [
        { type: 'feature', pattern: ['src/features/*'], capture: ['feature'] },
        { type: 'shared', pattern: ['src/shared/*'] },
        { type: 'app', pattern: ['src/app/*'] },
        { type: 'tokens', pattern: ['src/tokens/*'] },
        { type: 'lib', pattern: ['src/lib/*'] },
      ],
      'boundaries/ignore': ['**/*.test.*', '**/*.spec.*'],
    },
    rules: {
      'boundaries/element-types': [
        'warn',
        {
          default: 'disallow',
          rules: [
            { from: 'feature', allow: ['shared', 'lib', 'tokens'] },
            { from: 'shared', allow: ['shared', 'lib', 'tokens'] },
            { from: 'app', allow: ['feature', 'shared', 'lib', 'tokens'] },
          ],
        },
      ],
    },
  },

  // ============================================================
  // Host / Electron 命令处理函数：错误必须带分类（host/kernel/API.md §2.3）。
  // 现存违规按文件冻结在 eslint-rules/no-untyped-command-throw.baseline.json，只拦新增；
  // 守门由 host/kernel/tests/command-error-lint.test.ts 只跑本规则完成（host 不走全量 lint）。
  // ============================================================
  {
    files: ['host/**/*.ts', 'electron/**/*.ts'],
    ignores: ['**/tests/**', '**/*.test.ts', '**/__fixtures__/**', 'host/e2e/**'],
    plugins: {
      'ds-host': { rules: { 'no-untyped-command-throw': noUntypedCommandThrow } }
    },
    rules: {
      'ds-host/no-untyped-command-throw': 'error'
    }
  },

  // ============================================================
  // Host / Electron：不得使用 `@deprecated` 接口（插件生态 v1：kernel 的不兼容变更先标 @deprecated，
  // 见 host/kernel/API.md「稳定接口与弃用」）。需要类型信息；现存用法按文件冻结在
  // eslint-rules/no-deprecated.baseline.json，棘轮由 `bin/heavy node eslint-rules/no-deprecated.baseline.mjs` 守门。
  // ============================================================
  {
    files: ['host/**/*.ts', 'electron/**/*.ts'],
    ignores: ['**/tests/**', '**/*.test.ts', '**/__fixtures__/**', 'host/e2e/**'],
    languageOptions: {
      parserOptions: { project: ['./tsconfig.host.json'], tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      '@typescript-eslint/no-deprecated': 'error'
    }
  },

  // ============================================================
  // 忽略配置文件和构建产物
  // ============================================================
  {
    ignores: [
      'node_modules/**',
      'dist/**',
      'src-tauri/**',
      '*.config.{js,ts,mjs}',
      'scripts/**',
      'scripts/lint/eslint-rules/**',
      'e2e-tests/**',
      'mcp-servers/**'
    ]
  },
  // 禁用一些与现有代码不兼容的 TypeScript 规则（可后续逐步启用）
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-require-imports': 'off'
    }
  }
);
