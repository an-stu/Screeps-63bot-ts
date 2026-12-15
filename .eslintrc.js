module.exports = {
  env: {
    browser: true,
    es6: true,
    node: true
  },
  extends: [
    "eslint:recommended",
    "plugin:@typescript-eslint/recommended",
    "plugin:@typescript-eslint/recommended-requiring-type-checking",
    "plugin:import/errors",
    "plugin:import/warnings",
    "plugin:import/typescript",
    "prettier",
  ],
  parser: "@typescript-eslint/parser",
  parserOptions: {
    project: "tsconfig.json",
    sourceType: "module"
  },
  plugins: ["@typescript-eslint", "import"],
  settings: {
    "import/parsers": {
      "@typescript-eslint/parser": [".ts", ".tsx"]
    },
    "import/resolver": {
      typescript: {}
    }
  },
  rules: {
    "@typescript-eslint/array-type": "error",
    "@typescript-eslint/consistent-type-assertions": "error",
    "@typescript-eslint/consistent-type-definitions": "error",
    "@typescript-eslint/explicit-function-return-type": "off",
    "@typescript-eslint/explicit-member-accessibility": [
      "error",
      {
        accessibility: "explicit"
      }
    ],
    "@typescript-eslint/no-explicit-any": "off",
    "@typescript-eslint/no-parameter-properties": "off",
    // 保留显式断言以表达动态对象边界，避免移除后类型推断变窄。
    "@typescript-eslint/no-unnecessary-type-assertion": "off",
    // 旧代码大量使用嵌套回调复用 room/creep/index 等局部名；重命名收益低且易出错。
    "@typescript-eslint/no-shadow": "off",
    // Screeps 全局对象与 Memory 由运行时提供，字段只能是 any；这些规则无法分级治理。
    "@typescript-eslint/no-unsafe-argument": "off",
    "@typescript-eslint/no-unsafe-assignment": "off",
    "@typescript-eslint/no-unsafe-call": "off",
    "@typescript-eslint/no-unsafe-member-access": "off",
    "@typescript-eslint/no-unsafe-return": "off",
    // 保留对已知类型的约束，但允许 any 参与拼接/模板字符串。
    "@typescript-eslint/restrict-plus-operands": ["error", {
      allowAny: true,
      allowBoolean: true,
      allowNullish: true,
      allowNumberAndString: true
    }],
    "@typescript-eslint/restrict-template-expressions": ["error", {
      allowAny: true,
      allowBoolean: true,
      allowNullish: true,
      allowNumber: true
    }],
    // 原型方法被有意保存为未绑定函数，再由包装层用 call/apply 调用。
    "@typescript-eslint/unbound-method": "off",
    "@typescript-eslint/no-non-null-assertion": "off",
    "@typescript-eslint/no-unused-expressions": "error",
    "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    // 模块内函数引用后定义的 pro 对象，调用发生在模块初始化之后。
    "@typescript-eslint/no-use-before-define": ["error", { functions: false, variables: false }],
    "@typescript-eslint/prefer-for-of": "error",
    "@typescript-eslint/space-within-parens": ["off", "never"],
    "@typescript-eslint/unified-signatures": "error",
    "arrow-parens": ["off", "as-needed"],
    // Memory / WebAssembly / 私服字段（mass_stores、proc_exit 等）由外部约定命名。
    camelcase: ["error", { properties: "never" }],
    complexity: "off",
    "dot-notation": "error",
    "eol-last": "off",
    eqeqeq: ["error", "smart"],
    "guard-for-in": "off",
    "id-blacklist": ["error", "any", "Number", "number", "String", "string", "Boolean", "boolean", "Undefined"],
    "id-match": "error",
    "linebreak-style": "off",
    "max-classes-per-file": ["error", 1],
    "new-parens": "off",
    "newline-per-chained-call": "off",
    // 路径编码、位打包与 wasm 解析需要位运算。
    "no-bitwise": "off",
    "no-caller": "error",
    "no-cond-assign": "error",
    "no-console": "off",
    "no-eval": "error",
    "no-invalid-this": "off",
    "no-multiple-empty-lines": "off",
    "no-new-wrappers": "error",
    "no-shadow": "off",
    "no-throw-literal": "error",
    "no-trailing-spaces": "off",
    "no-undef-init": "error",
    // Screeps 运行时私有字段与 Memory 键沿用下划线命名。
    "no-underscore-dangle": "off",
    "no-var": "error",
    "object-shorthand": "error",
    "one-var": ["error", "never"],
    "quote-props": "off",
    radix: "error",
    // import 声明顺序承载模块初始化顺序（mount/coldBoot），只排序成员。
    "sort-imports": ["error", { ignoreDeclarationSort: true }],
    "spaced-comment": "error",
  },
  overrides: [
    {
      // .d.ts 只有声明：declare var、多类声明与无访问修饰符都是合法写法。
      files: ["src/**/*.d.ts"],
      rules: {
        "no-var": "off",
        "max-classes-per-file": "off",
        "@typescript-eslint/explicit-member-accessibility": "off",
        "@typescript-eslint/no-unused-vars": "off"
      }
    }
  ]
};
