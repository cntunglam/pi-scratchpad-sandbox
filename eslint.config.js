import js from "@eslint/js";
import babelParser from "@babel/eslint-parser";
import prettier from "eslint-config-prettier/flat";
import globals from "globals";

export default [
	{ ignores: ["node_modules/**", "dist/**"] },
	js.configs.recommended,
	{
		files: ["**/*.ts"],
		languageOptions: {
			globals: { ...globals.node },
			// typescript-eslint does not support TypeScript 7 yet, so Babel parses the TS syntax.
			parser: babelParser,
			parserOptions: {
				requireConfigFile: false,
				babelOptions: { presets: ["@babel/preset-typescript"] },
			},
		},
		rules: {
			// tsc (strict, noUnusedLocals) catches these; Babel strips type-only uses, so the core rules false-positive.
			"no-undef": "off",
			"no-unused-vars": "off",
		},
	},
	prettier,
];
