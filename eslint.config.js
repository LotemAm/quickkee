import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import { fixupPluginRules } from '@eslint/compat';

export default tseslint.config(
  { ignores: ['**/dist_chrome/**', '**/dist_chrome_test/**', '**/dist_chrome_e2e_prod/**', '**/dist_firefox/**', '**/playwright-report/**', '**/test-results/**', '**/node_modules/**', 'plans/**', 'docs/**', 'public/**', '.claude/worktrees/**'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    // eslint-plugin-react and eslint-plugin-jsx-a11y still call context APIs removed in
    // ESLint 10 (e.g. context.getFilename); fixupPluginRules shims them until upstream ships support.
    plugins: { react: fixupPluginRules(react), 'react-hooks': reactHooks, 'jsx-a11y': fixupPluginRules(jsxA11y) },
    languageOptions: { globals: { chrome: 'readonly' } },
    settings: { react: { version: 'detect' } },
    rules: {
      ...react.configs.recommended.rules,
      // Preserve the existing Hooks checks across the React Compiler preset change.
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      ...jsxA11y.configs.recommended.rules,
      'react/react-in-jsx-scope': 'off',
      // Mechanical: allow an intentional `_`/`_foo` prefix to opt out of unused-vars.
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
  {
    // Node-executed fixture-generator scripts (not extension runtime code) need Node globals.
    files: ['**/*.mjs'],
    languageOptions: { globals: { URL: 'readonly', Buffer: 'readonly', console: 'readonly', process: 'readonly' } },
  },
  {
    // Downgrade only: test-seam code (unit test files, e2e specs/helpers, and the
    // VITE_QK_TEST-gated test harness block in background/testCommands.ts) legitimately
    // deals with loosely-typed mocks, fixtures, and an ad-hoc wire protocol. Real
    // production code keeps this rule at 'error' via the block above.
    files: ['**/*.test.ts', 'tests/e2e/**/*.{ts,mjs}', 'src/pages/background/testCommands.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
);
