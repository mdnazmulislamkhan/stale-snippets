# stale-snippets

Agent skills, guides and tutorials teach code for npm and PyPI packages that keep changing. When a package renames an export or drops an option, the Markdown stays the same, and coding agents and people copy an example that no longer works.

`stale-snippets` reads the JavaScript, TypeScript and Python examples in your Markdown files, downloads the packages they import, and reports the names, options and import paths that the published packages no longer have. It never runs the examples.

People have been finding these by hand:

- [MengTo/Skills#17](https://github.com/MengTo/Skills/issues/17): a skill uses the `cobe` 0.6 API and breaks on 2.x
- [Ayomisco/avaxskills#4](https://github.com/Ayomisco/avaxskills/issues/4): a skill calls wagmi v2 the latest and teaches a deprecated hook
- [K-Dense-AI/scientific-agent-skills#371](https://github.com/K-Dense-AI/scientific-agent-skills/issues/371): a Python skill imports modules that `alphagenome` 2 moved
- [crewAIInc/crewAI#8944](https://github.com/crewAIInc/crewAI/issues/8944) and [langchain-ai/docs#1195](https://github.com/langchain-ai/docs/issues/1195): Python docs import names that are gone, in 23 files in the second case
- [an MCP server guide](https://github.com/Integral-Productivity/integral-productivity-engineering-claude-plugin/issues/34) that uses an old shape of the MCP SDK

## Install

You need Node.js 22 or newer, with npm. Python is not needed.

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

This is the Python skill from the `alphagenome` issue:

```
$ stale-snippets skills/alphagenome
skills/alphagenome/references/model-api.md
  18  error  'alphagenome.models' has no export 'dna_client' (alphagenome@2.1.0)  missing-export
  18  error  'alphagenome.models' has no export 'variant_scorers' (alphagenome@2.1.0)  missing-export

skills/alphagenome/SKILL.md
  192  error  'alphagenome.models' has no export 'dna_client' (alphagenome@2.1.0)  missing-export
  192  error  'alphagenome.models' has no export 'variant_scorers' (alphagenome@2.1.0)  missing-export

6 snippets, 2 packages: 4 errors, 0 warnings
```

| Rule | Level | Meaning |
|---|---|---|
| `missing-export` | error | the package does not export this name |
| `missing-member` | error | the object has no such method or property |
| `unknown-option` | error | the function does not know this option |
| `missing-path` | error | `package/path` cannot be imported |
| `missing-package` | error | the package is not on npm or PyPI |
| `missing-version` | error | the document installs a version that does not exist |
| `deprecated` | warning | the package or its types say it is deprecated, or PyPI lists it as archived |
| `not-on-npm` | warning | a scoped package is not on npm, so it may be private |

The exit code is 1 for errors and 2 if a package could not be checked. `--strict` makes warnings fail too, and `--json` prints the result for other programs.

### Which version is checked

The latest one, unless the same file names a version in an install command (`npm install cobe@0.6`, `uv add "mcp<2"`), in a `package.json` example or in a list of requirements. The other files of an agent skill use the versions from its `SKILL.md`. If your guide is about an old version on purpose, write that version in the install command and it will be checked against that.

### Which Python packages are checked

The name in an `import` does not say for certain which PyPI package it comes from. A Python import is checked when one of the scanned files installs that package with pip, uv, Poetry or PDM, or when it is in a list of well-known packages in [python.js](src/python.js). Other imports are left out of the count.

Packages come from PyPI, or from the index in `PIP_INDEX_URL`.

### Skipping an example

Put `<!-- stale-snippets-ignore -->` on the line above it. Examples introduced with words like "before", "deprecated" or "don't", in the text or in a comment, are skipped already, and so are lines marked `[!code --]`. In Python, an example that catches `ImportError` is skipped too.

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

[docrot](https://github.com/getdocrot/docrot) and [typescript-docs-verifier](https://github.com/bbc/typescript-docs-verifier) check a project's docs against that project's own code, and docrot also checks links and scripts. Use them for the README of a library you maintain. [pytest-codeblocks](https://github.com/nschloe/pytest-codeblocks) runs the Python blocks of a Markdown file as tests, which finds more, but needs every package installed and every example runnable. `stale-snippets` checks examples against packages that other people publish, at the version a reader would install today, and runs nothing.

## Limits

- It checks only blocks that import or require a package. An example split over several blocks is checked one block at a time.
- It trusts the published types. A package without types gets only the package and path checks, and a mistake in the types becomes a mistake in the report.
- A changed behavior with the same names is not found. In the `cobe` issue, for example, `width` also changed meaning, and the tool cannot see that.
- In Python it reports only what the package's own files prove. Modules that build their names while they run, compiled code, pydantic models and calls to overloaded functions are mostly left alone, so a clean result does not mean that every example works.
- Python packages that have no wheel, or whose smallest wheel is over 200 MB, are listed as not checked.
- Names that a plugin adds to another package's types can be reported by mistake. `expect()` matchers, Express's `req.user` and `@prisma/client` are left out for this reason.
- The first run downloads every imported package, without running install scripts. 134 packages took about four minutes. Later runs reuse `~/.cache/stale-snippets` and ask npm and PyPI only for new versions. With the packages in the cache, the 1,393 examples in the Python part of the LangChain docs took about two minutes.
- Tested on Linux only.

## Development

```bash
npm install
npm test
```

The tests start a small npm registry and a small PyPI on your computer, so they do not download packages.

The dependencies are [TypeScript](https://www.npmjs.com/package/typescript), [Pyright](https://www.npmjs.com/package/pyright) for the Python types, and [fflate](https://www.npmjs.com/package/fflate) to open wheels.

## License

MIT
