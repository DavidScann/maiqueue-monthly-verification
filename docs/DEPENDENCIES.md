# Dependency audit at extraction

Recorded 2026-12-11. Run `npm audit` again before any deployment; results change
with the advisory database. This snapshot reports 31 affected
packages (1 high, 29 moderate, 1 low, 0 critical).

The extraction pins patched Happy DOM, decode-uri-component, PostCSS and tar
resolutions. The inherited Expo/Metro image-size 1.x API is incompatible with
the patched 2.x API; overriding it broke Android asset bundling in validation,
so that build-only high-severity advisory remains explicit. Only trusted bundled
project images should be built until Metro/Expo can be upgraded together. Remaining warnings are inherited mainly from the native
Expo/build/test toolchain. Static browser production assets do not run npm, Expo,
Metro, Happy DOM or the SDK development servers on users' devices. Treat remaining
advisories as maintenance work; no audit is claimed clean merely because tests pass.
The project does not expose a public development server or arbitrary HTML input
to its test DOM.

| Package | Severity | Advisory/dependency |
| --- | --- | --- |
| @expo/cli | moderate | Transitive advisory; see npm audit |
| @expo/fingerprint | moderate | Transitive advisory; see npm audit |
| @expo/metro-config | moderate | Transitive advisory; see npm audit |
| @jest/transform | moderate | Transitive advisory; see npm audit |
| @react-native/babel-plugin-codegen | moderate | Transitive advisory; see npm audit |
| @react-native/babel-preset | moderate | Transitive advisory; see npm audit |
| @react-native/codegen | moderate | Transitive advisory; see npm audit |
| @react-native/community-cli-plugin | moderate | Transitive advisory; see npm audit |
| @react-native/dev-middleware | moderate | Transitive advisory; see npm audit |
| @typescript-eslint/eslint-plugin | moderate | Transitive advisory; see npm audit |
| @typescript-eslint/parser | moderate | Transitive advisory; see npm audit |
| @typescript-eslint/type-utils | moderate | Transitive advisory; see npm audit |
| @typescript-eslint/typescript-estree | moderate | Transitive advisory; see npm audit |
| @typescript-eslint/utils | moderate | Transitive advisory; see npm audit |
| @vue/language-core | moderate | Transitive advisory; see npm audit |
| babel-jest | moderate | Transitive advisory; see npm audit |
| babel-plugin-istanbul | moderate | Transitive advisory; see npm audit |
| babel-preset-expo | moderate | Transitive advisory; see npm audit |
| chromium-edge-launcher | moderate | Transitive advisory; see npm audit |
| esbuild | low | esbuild allows arbitrary file read when running the development server on Windows |
| expo | moderate | Transitive advisory; see npm audit |
| glob | moderate | Glob : `ignore` patterns lack the braceExpandMax limit applied to `pattern`; Glob: Absolute `ignore` pattern silently bypassed when `root`/`cwd` path contains braces |
| image-size | high | image-size: JXL and HEIF parsers allow denial of service through infinite loops; image-size: ICNS parser allows denial of service through an infinite loop |
| minimatch | moderate | minimatch has potential denial of service via globparts amplification; minimatch: minimatch.escape() output matches more or less than the literal input |
| react-native | moderate | Transitive advisory; see npm audit |
| react-native-reanimated | moderate | Transitive advisory; see npm audit |
| rimraf | moderate | Transitive advisory; see npm audit |
| test-exclude | moderate | Transitive advisory; see npm audit |
| typescript-eslint | moderate | Transitive advisory; see npm audit |
| uuid | moderate | uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided |
| vite-plugin-dts | moderate | Transitive advisory; see npm audit |
