/* ESLint 설정(flat config, ESLint 9).
   예전 .eslintrc.cjs와 같은 규칙을 유지한다. eslint 8의 의존성(rimraf → glob)에 걸린 취약점 경고를
   없애려고 9로 올렸다 — 10은 eslint-plugin-react가 아직 지원하지 않는다. */
import js from '@eslint/js'
import globals from 'globals'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'

export default [
  { ignores: ['dist', 'coverage', 'node_modules'] },
  js.configs.recommended,
  react.configs.flat.recommended,
  react.configs.flat['jsx-runtime'],
  {
    files: ['**/*.{js,jsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.es2021, ...globals.node },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: { react: { version: 'detect' } },
    plugins: { 'react-hooks': reactHooks, 'react-refresh': reactRefresh },
    linterOptions: { reportUnusedDisableDirectives: 'error' },
    rules: {
      // eslint-plugin-react-hooks v4의 recommended와 같은 두 규칙만 켠다
      // (v7 recommended에 새로 들어간 React Compiler 규칙은 이번 범위가 아니다).
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      // 사용하지 않는 변수는 오류. 단, 의도적으로 버리는 인자는 _ 접두사로 표시.
      // eslint 9는 catch 변수도 검사하므로(caughtErrors 기본값 변경) 예전과 같게 끈다.
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }],
      // PropTypes는 공용 컴포넌트에만 선언하는 것이 이 저장소의 관행이라 강제하지 않는다.
      'react/prop-types': 'off',
    },
  },
  {
    files: ['**/*.test.js', '**/*.test.jsx', 'src/test/**'],
    languageOptions: {
      globals: {
        describe: 'readonly', it: 'readonly', test: 'readonly', expect: 'readonly',
        beforeEach: 'readonly', afterEach: 'readonly', beforeAll: 'readonly',
        afterAll: 'readonly', vi: 'readonly', global: 'writable',
      },
    },
  },
]
