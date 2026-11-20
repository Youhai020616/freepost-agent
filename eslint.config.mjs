import tsPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";

export default [{
  files: ["**/*.ts"],
  languageOptions: { parser: tsParser },
  plugins: { "@typescript-eslint": tsPlugin },
  rules: {
    ...tsPlugin.configs.recommended.rules,
    "no-debugger": "error",
    "no-var": "error",
    "prefer-const": "error",
  },
}];
