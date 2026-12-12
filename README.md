# Lunaria

Monorepo for the standalone libraries and tooling around ChatLuna v2.

| Package | Path | npm |
| --- | --- | --- |
| Upstream patches for Koishi, Satori, Cordis and adapters | `packages/patchbay` | `@chatluna/patchbay` |
| QQ face and reaction catalog | `packages/qface` | `@chatluna/qface` |
| Path containment checks | `packages/path-guard` | `@chatluna/path-guard` |
| Rolldown builder for yakumo | `packages/yakumo-rolldown` | `@dingyi222666/yakumo-rolldown` |

Each package keeps its own build, test and publish settings; history from the original repositories is preserved.

```sh
yarn install
yarn lint && yarn typecheck && yarn build && yarn verify && yarn test
yarn workspace @chatluna/patchbay refresh edit <pkg>   # run a single package script
```
