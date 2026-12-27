# Contributing

## Development and checks

```bash
pnpm --dir webui install --frozen-lockfile
pnpm --dir webui dev      # browser preview with mock device data
pnpm --dir webui lint
pnpm --dir webui test     # runs tests/module/ and tests/webui/
pnpm --dir webui build    # writes to module/webroot/ (untracked)
shellcheck -s sh -S error module/*.sh module/dummy_zip/customize.sh
```

Run a single test file with `node --test tests/module/nuke.test.cjs`. Module tests need a POSIX shell (Git Bash on Windows, or set `TEST_SHELL`).

## Things to keep in mind

- Never commit `module/webroot/` or `webui/public/uad.json`. CI fetches the UAD-ng list during builds. Run `node scripts/fetch-uad.cjs` inside `webui/` if you want it in a local build.
- App descriptions and removal levels come from [UAD-ng](https://github.com/Universal-Debloater-Alliance/universal-android-debloater-next-generation). Send package or description edits there, and open issues here only for how System App Nuker loads or displays them.
- Config options live in both [module/config.sh](module/config.sh) and [webui/src/data/config.ts](webui/src/data/config.ts). Add labels in [webui/src/data/i18n/en.ts](webui/src/data/i18n/en.ts) and preserve existing settings in [module/customize.sh](module/customize.sh).
- To add a translation, copy [webui/src/data/i18n/en.ts](webui/src/data/i18n/en.ts) and register it in [webui/src/lib/i18n.ts](webui/src/lib/i18n.ts).
- Local tests mock mounting, whiteouts, and root managers. Note in your PR what you ran locally and what you tested on a real device.
