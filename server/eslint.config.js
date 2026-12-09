const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  { ignores: ["node_modules/"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: globals.node,
    },
    rules: {
      // Express only treats a handler as an error handler when it takes 4
      // arguments, so unused leading ones are named with a leading underscore.
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
];
