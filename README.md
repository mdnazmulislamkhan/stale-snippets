# stale-snippets

Agent skills, guides and tutorials teach code for npm packages that keep changing. When a package renames an export or drops an option, the Markdown stays the same, and coding agents and people copy an example that no longer works.

`stale-snippets` reads the JavaScript and TypeScript examples in your Markdown files, downloads the packages they import, and reports every name, option and import path that the published types no longer have. It never runs the examples.

People have been finding these by hand:

- [MengTo/Skills#17](https://github.com/MengTo/Skills/issues/17): a skill uses the `cobe` 0.6 API and breaks on 2.x
- [Ayomisco/avaxskills#4](https://github.com/Ayomisco/avaxskills/issues/4): a skill calls wagmi v2 the latest and teaches a deprecated hook
- [an MCP server guide](https://github.com/Integral-Productivity/integral-productivity-engineering-claude-plugin/issues/34) that uses an old shape of the MCP SDK

## Install

You need Node.js 22 or newer, with npm.

```bash
npm install -g github:mdnazmulislamkhan/stale-snippets
```

## Use

Give it files or directories. This is the skill from the first issue above:

```
$ stale-snippets agent-skills/web-design/cobejs
agent-skills/web-design/cobejs/SKILL.md
  63  error  'onRender' is not a known option (cobe@2.2.1)  unknown-option

1 snippets, 1 packages: 1 errors, 0 warnings
```

And one from the second repository, where wagmi's own types say what to use instead:

```
$ stale-snippets skills/evm-wallet-integration
skills/evm-wallet-integration/SKILL.md
  221  warning  'useAccount' is deprecated: use `useConnection` instead (wagmi@3.7.12)  deprecated
  225  warning  'connectors' is deprecated: use `useConnectors` instead (wagmi@3.7.12)  deprecated
  225  warning  'connect' is deprecated: use `mutate` instead (wagmi@3.7.12)  deprecated
  227  warning  'disconnect' is deprecated: use `mutate` instead (wagmi@3.7.12)  deprecated
  229  warning  'switchChain' is deprecated: use `mutate` instead (wagmi@3.7.12)  deprecated
```

| Rule | Level | Meaning |
|---|---|---|
| `missing-export` | error | the package does not export this name |
| `missing-member` | error | the object has no such method or property |
| `unknown-option` | error | the function does not know this option |
| `missing-path` | error | `package/path` cannot be imported |
| `missing-package` | error | the package is not on npm |
| `missing-version` | error | the document installs a version that does not exist |
| `deprecated` | warning | the package or its types say it is deprecated |
| `not-on-npm` | warning | a scoped package is not on npm, so it may be private |

The exit code is 1 for errors and 2 if a package could not be checked. `--strict` makes warnings fail too, and `--json` prints the result for other programs.

### Which version is checked

The latest one, unless the same file names a version in an install command (`npm install cobe@0.6`) or in a `package.json` example. If your guide is about an old version on purpose, write that version in the install command and it will be checked against that.

### Skipping an example

Put `<!-- stale-snippets-ignore -->` on the line above it. Examples introduced with words like "before", "deprecated" or "don't", in the text or in a comment, are skipped already.

### In CI

A scheduled run finds examples that broke because a package released a new version:

```yaml
on:
  schedule:
    - cron: "0 6 * * 1"
jobs:
  snippets:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npx --yes github:mdnazmulislamkhan/stale-snippets skills docs
```

## Similar tools

[docrot](https://github.com/getdocrot/docrot) and [typescript-docs-verifier](https://github.com/bbc/typescript-docs-verifier) check a project's docs against that project's own code, and docrot also checks links and scripts. Use them for the README of a library you maintain. `stale-snippets` checks examples against packages that other people publish, at the version a reader would install today.

## Limits

- It checks JavaScript and TypeScript blocks only, and only blocks that import or require a package. An example split over several blocks is checked one block at a time.
- It trusts the published types. A package without types gets only the package and path checks, and a mistake in the types becomes a mistake in the report.
- A changed behavior with the same names is not found. In the `cobe` issue, for example, `width` also changed meaning, and the tool cannot see that.
- Names that a plugin adds to another package's types can be reported by mistake. `expect()` matchers, Express's `req.user` and `@prisma/client` are left out for this reason.
- The first run downloads every imported package, without running install scripts. 134 packages took about four minutes. Later runs reuse `~/.cache/stale-snippets` and ask npm only for new versions.
- Tested on Linux only.

## Development

```bash
npm install
npm test
```

The tests start a small local npm registry, so they do not download packages.

The only dependency is [TypeScript](https://www.npmjs.com/package/typescript).

## License

MIT
