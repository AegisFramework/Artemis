# Contributing to Artemis

Thank you for helping. This page covers how to set the project up, what a change needs, and how a version is released.

## Set up

You need [Bun](https://bun.sh) (the tests, the build and the scripts run with it) and Node (the version in `.nvmrc`, for the package checks).

```bash
bun install
bun run test
```

`git config blame.ignoreRevsFile .git-blame-ignore-revs` makes `git blame` skip the commits that only reformatted the code.

## What a change needs

- **Tests.** Every change comes with tests in `test/`, next to the ones for the same module (`storage.test.ts`, `focus.test.ts`, `debug.test.ts`…). They run in Bun with [happy-dom](https://github.com/capricorn86/happy-dom) and [fake-indexeddb](https://github.com/dumbmatter/fakeIndexedDB) (`test/setup.ts`); `test/helpers.ts` has a Web Storage double, with an optional quota, and a way to replace a global for one test.
- **The house style.** `bun run lint` checks it with [@aegis-framework/eslint-config](https://www.npmjs.com/package/@aegis-framework/eslint-config), shared by every Aegis Framework project, and `bunx eslint . --fix` applies almost all of it. Names are full words, not abbreviations.
- **Documentation.** Public members have a TSDoc comment that says what they do and when to use them, and the README shows every part of the API with an example.
- **Compatibility.** Artemis is used by other projects, so prefer adding to the API over changing it. A change to what an existing method does, or a removed or renamed export, is a breaking change: say so in the pull request.
- **Relative imports name their `.js` file** (`from './Space.js'`). The project compiles with `module: NodeNext`, so TypeScript reminds you.

Before opening a pull request, run what CI runs:

```bash
bun run test
bun run build           # lints and type-checks first
bun run check:package   # publint and arethetypeswrong
```

## Try it in a browser

`test/index.html` runs Artemis in a real browser. Build, serve the repository and open `/test/`:

```bash
bun run build
bunx http-server .
```

## Release

1. Set the new version in `package.json`, following [semantic versioning](https://semver.org) (while it's 0.x, a breaking change raises the minor version).
2. `npm publish`. `prepublishOnly` builds, then runs the package checks, so a broken build or package never reaches npm.
