/**
 * ESLint 自定义规则：禁止使用原生 <button> 元素
 *
 * 根据 docs/frontend/README.md 与 docs/CODE_STYLE.md 规范，所有按钮必须使用 DsButton 组件。
 *
 * @example
 * // 错误写法
 * <button onClick={handleClick}>点击</button>
 *
 * // 正确写法
 * <DsButton onClick={handleClick}>点击</DsButton>
 */

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'suggestion',
    docs: {
      description: '禁止使用原生 <button> 元素，请使用 DsButton 组件',
      recommended: true,
    },
    messages: {
      noNativeButton: '禁止使用原生 <button> 元素。请使用 DsButton (@/components/ui/DsButton)。参见 docs/frontend/README.md 规范。',
    },
    schema: [], // 无配置选项
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        // 检查是否是 <button> 元素
        if (
          node.name &&
          node.name.type === 'JSXIdentifier' &&
          node.name.name === 'button'
        ) {
          context.report({
            node,
            messageId: 'noNativeButton',
          });
        }
      },
    };
  },
};
