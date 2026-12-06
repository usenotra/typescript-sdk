import manifest from "./package.json" with { type: "json" };

/** @type {import("knip").KnipConfig} */
export default {
  entry: [
    // tshy maps these sources to the published ESM/CommonJS exports in dist.
    ...Object.values(manifest.tshy.exports).filter((path) => path !== "./package.json"),
    // Bun discovers runtime tests; tsc alone runs these type fixtures.
    "tests/types/**/*.ts",
  ],
  ignoreIssues: {
    // Category and confidence aliases are used by /classify and /signatures declarations.
    "src/tracking/types.ts": ["types"],
  },
};
