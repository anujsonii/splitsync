import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['dist', 'dev-dist', 'coverage', 'playwright-report', 'test-results'] },
  {
    extends: [
      js.configs.recommended,
      // Type-aware linting: this is what makes rules like
      // no-floating-promises work, which matters for the sync engine.
      ...tseslint.configs.recommendedTypeChecked,
      // eslint-plugin-react-hooks v7 moved the flat config under
      // `configs.flat`; `configs['recommended-latest']` is now the legacy
      // eslintrc shape and crashes ESLint 10.
      reactHooks.configs.flat['recommended-latest'],
      prettier,
    ],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser, ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { 'react-refresh': reactRefresh },
    rules: {
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // `any` is banned outright — the brief requires it and it keeps the
      // money/sync types honest.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
    },
  },
  {
    // shadcn/ui components are vendored in by its CLI, not hand-written. Keep
    // them lintable but do not fight the generator over import style, and do
    // not apply the fast-refresh rule to files that export variant maps.
    files: ['src/components/ui/**/*.tsx'],
    rules: {
      '@typescript-eslint/consistent-type-imports': 'off',
      'react-refresh/only-export-components': 'off',
    },
  },
  {
    // The route manifest is a table of routes, not a component module: it
    // exports the route objects and the lazy wrappers the router needs. Fast
    // Refresh cannot preserve state across an edit to a route table anyway, so
    // the rule has nothing to protect here.
    files: ['src/app/router.tsx'],
    rules: { 'react-refresh/only-export-components': 'off' },
  },
  {
    // Config files are plain JS run by Node, outside the app's TS project.
    files: ['*.js', '*.config.ts'],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
