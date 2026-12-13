# Lunaria

[![GitHub](https://img.shields.io/badge/GitHub-ChatLunaLab%2Flunaria-181717?style=flat-square&logo=github)](https://github.com/ChatLunaLab/lunaria)
[![License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)](https://github.com/ChatLunaLab/lunaria)

Standalone MIT libraries and build tooling monorepo for [ChatLuna](https://github.com/ChatLunaLab/chatluna).

> Looking for official ChatLuna plugins, platform adapters, and services? See the sister repository [ChatLunaLab/lunarium](https://github.com/ChatLunaLab/lunarium).

## Packages

| Package | Version | Description |
| --- | --- | --- |
| [`@chatluna/patchbay`](./packages/patchbay) | [![npm](https://img.shields.io/npm/v/@chatluna/patchbay?style=flat-square)](https://www.npmjs.com/package/@chatluna/patchbay) | Upstream patches for Koishi, Satori, Cordis, and adapters |
| [`@chatluna/qface`](./packages/qface) | [![npm](https://img.shields.io/npm/v/@chatluna/qface?style=flat-square)](https://www.npmjs.com/package/@chatluna/qface) | QQ face and reaction catalog |
| [`@chatluna/path-guard`](./packages/path-guard) | [![npm](https://img.shields.io/npm/v/@chatluna/path-guard?style=flat-square)](https://www.npmjs.com/package/@chatluna/path-guard) | Path containment and traversal checks |
| [`@dingyi222666/yakumo-rolldown`](./packages/yakumo-rolldown) | [![npm](https://img.shields.io/npm/v/@dingyi222666/yakumo-rolldown?style=flat-square)](https://www.npmjs.com/package/@dingyi222666/yakumo-rolldown) | Rolldown bundler plugin for Yakumo |

## Development

Each package keeps its own build, test, and publish settings; commit history from the original repositories is preserved.

```sh
yarn install
yarn lint && yarn typecheck && yarn build && yarn verify && yarn test

# Run a script in a single workspace
yarn workspace @chatluna/patchbay refresh edit <pkg>
```

## License

MIT
