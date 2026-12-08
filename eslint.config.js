import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  // mobile-lite/client/*.js는 build.py가 한 스크립트로 이어 붙인 뒤에야 이름이 다 보인다.
  // (이어 붙인 결과물은 이 규칙 그대로 통과한다.)
  globalIgnores(['dist', 'node_modules', 'mobile-lite/client']),

  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      // 안 쓰는 변수 있다고 뭐라 하는 거 끄기
      'no-unused-vars': 'off',

      // useEffect dependency 배열 뭐라 하는 거 끄기
      'react-hooks/exhaustive-deps': 'off',
      'react-hooks/refs': 'off',
      // Vite React Refresh 관련 잔소리 끄기
      'react-refresh/only-export-components': 'off',
    },
  },
])