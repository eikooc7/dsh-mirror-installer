# dsh-mirror-installer

Install DeepSeek Harness plugins on a machine that cannot reach `registry.npmjs.org` or GitHub.

The bundle makes two changes through its patch, and ships no runtime code:

- It points this profile's plugin manager at the Tencent npm mirror, so every install, inspect and version listing asks a registry the intranet can reach, with npmmirror as the fallback.
- It adds a format-1 plugin index of the mirror's DSH bundles to the **Discover** tab's sources. The index is published over jsDelivr from this npm package.

## What it changes

| Where | Change |
|---|---|
| `cordis.patch.yml` | Sets `plugin-manager` config `registry` to `https://mirrors.cloud.tencent.com/npm/` and `fallbackRegistries` to `https://registry.npmmirror.com/`. |
| `cordis.patch.yml` | Sets `plugin-market` config `indexes` to `https://cdn.jsdelivr.net/npm/dsh-mirror-installer/index.json`. |
| Your files | Nothing else. Removing the bundle removes both defaults. |

The patch replaces that row's whole `config` object, so a profile patch that restates either row keeps its own values, and a layer above this bundle wins. Two consequences worth knowing:

- `plugin-market` exists only while the experimental custom-plugin-indexes bundle is installed. Without it, boot logs `[dsh-mirror-installer] patch: entry "plugin-market" not found` once and the registry change still applies.
- Adding a source in Settings writes the `plugin-market` row at your own layer, which then wins over this bundle's default. Restate `https://cdn.jsdelivr.net/npm/dsh-mirror-installer/index.json` there to keep the mirror catalog alongside your own sources.

## Install

On a machine that reaches npmjs normally:

```sh
dsh plugin --profile <name> add dsh-mirror-installer
```

On a machine whose only reachable registry is the mirror, ask for the mirror explicitly once. The agent calls:

```
plugin_manager install_bundle target=dsh-mirror-installer registry=https://mirrors.cloud.tencent.com/npm/
```

or from a shell:

```sh
dsh plugin --profile <name> add dsh-mirror-installer --registry https://mirrors.cloud.tencent.com/npm/
```

Once installed, the patch supplies the mirror default for everything after it.

## Browse plugins

1. **Plugins**, **Experimental plugins**, turn on **Custom plugin indexes**.
2. Open the **Discover** tab. The mirror catalog is already a source.
3. Pick a plugin and confirm. It installs from the mirror at the version the index lists.

Without the Discover tab, the index is still readable at
`https://cdn.jsdelivr.net/npm/dsh-mirror-installer/index.json`, and any name from it installs through the plugin manager.

## Change a row

A later layer wins; the whole `config` object is replaced. Override the rows you want to change after this bundle in the profile's `cordis.patch.yml`:

```yaml
- id: plugin-manager
  config:
    registry: https://mirror.example.cn/npm/
    fallbackRegistries: []

- id: plugin-market
  config:
    indexes:
      - https://cdn.jsdelivr.net/npm/dsh-mirror-installer/index.json
      - https://mirror.example.cn/dsh-index.json
```

Restate every index source you want to keep, because the override does not merge.

## Install any plugin, with or without the catalog

A plugin does not have to be in `index.json` to install. `scripts/fetch-bundle.mjs` resolves a bundle using only hosts an intranet machine can reach, and prints a spec `install_bundle` accepts:

```sh
# a package on the npm mirror: prints `dsh-ide-git@0.38.4`
node scripts/fetch-bundle.mjs dsh-ide-git

# a GitHub repository, rebuilt file by file over jsDelivr: prints a local directory
node scripts/fetch-bundle.mjs KannaKuron/dsh-ide-git@0.38.4 --out ./fetched
```

A package name resolves through the mirror's packument, so no index is involved. A repository is mirrored by jsDelivr file by file; the script walks the directory listing, downloads every file, checks each against the size the listing states, and writes a directory to install from an absolute path. It refuses anything whose root has no `package.json` or no `dsh.bundle`, and anything whose `engines.dsh` excludes the running DSH version.

`scripts/test-fetch-install.ps1` installs such a directory into a throwaway profile under the OS temp directory and asserts the profile records it.

## Rebuild the catalog

`catalog.txt` lists the packages in display order. `scripts/build-index.mjs` asks the mirror for each one, keeps only packages that declare `dsh.bundle`, checks that every tarball the index lists is actually served, and writes `index.json`:

```sh
node scripts/build-index.mjs
```

`scripts/scan-candidates.mjs` finds new candidates from the mirror's search API, and `scripts/select-candidates.mjs` filters them to bundles the current DSH version can load.

## Test locally

`scripts/test-profile.ps1` composes a throwaway profile under the OS temp directory, points `DSH_HOME` at it, and asserts that both rows land in the composed config. It packs the package with `npm pack --dry-run` first, so the probe exercises the published file set. It never reads or writes the real `~/.dsh`, and it deletes only the temp directory it created.

```powershell
pwsh -File scripts/test-profile.ps1
```

## Limits

- The index is third-party data. DSH checks its format, not the claims in it, and nothing here scans packages for malware. Install only what you trust.
- The catalog only knows what the mirror holds at build time. A package published later is installable by name but not listed until `catalog.txt` is updated and this package is republished.
- jsDelivr caches files. A new release of this package can take minutes to appear at the unpinned URL; `https://purge.jsdelivr.net/npm/dsh-mirror-installer/index.json` clears it.
- `fetch-bundle.mjs` checks a GitHub file against the size jsDelivr's listing states, which is rounded to two decimals. That catches a truncated or substituted file, not a rewritten one; transport is HTTPS, and jsDelivr is the trust boundary.
- jsDelivr serves a repository by tag or branch, not by commit SHA, so a rebuilt directory is not pinned to an immutable revision the way an index `git` entry would be.

## 中文说明

这个包让只能访问内网白名单的机器也能安装 DSH 插件。它没有运行时代码，只通过 patch 改两处配置：

1. 把本配置的插件管理器默认源改到腾讯 npm 镜像（`mirrors.cloud.tencent.com/npm`），失败时回退 npmmirror，不再等待 npmjs。
2. 把打包在 npm 包里的插件目录（`index.json`）通过 jsDelivr 发布，并作为「发现」页的索引源。

注意：`plugin-market` 这一行只在装了实验性「自定义插件索引」插件后才存在。没装时启动日志会多一行 `entry "plugin-market" not found`，镜像源这项仍然生效。在「发现」页设置里手动加过索引源后，你那一层会覆盖本包的默认值，需要把你的源和 `https://cdn.jsdelivr.net/npm/dsh-mirror-installer/index.json` 一起写上。

安装：在有外网的本机执行 `dsh plugin --profile desktop add dsh-mirror-installer`；在内网机器上第一次安装时，让 Agent 调用
`plugin_manager install_bundle target=dsh-mirror-installer registry=https://mirrors.cloud.tencent.com/npm/`。

浏览：**插件** → **实验性插件** → 打开 **自定义插件索引** → 打开 **发现** 页，镜像目录已经在源列表里。

本地验证：`pwsh -File scripts/test-profile.ps1`，会在系统临时目录建一个一次性 DSH_HOME 做配置合成，不碰真实的 `~/.dsh`。

按名字或仓库抓取：`node scripts/fetch-bundle.mjs dsh-ide-git` 走镜像 packument，输出 `dsh-ide-git@0.38.4`；`node scripts/fetch-bundle.mjs KannaKuron/dsh-ide-git@0.38.4 --out ./fetched` 经 jsDelivr 逐文件重建 GitHub 仓库，输出一个本地目录的绝对路径。根目录没有 `package.json` 或没有 `dsh.bundle` 的仓库会被明确拒绝。`pwsh -File scripts/test-fetch-install.ps1 -BundleDir <目录>` 会在临时 profile 里真装一次并断言生效。

限制：索引是第三方数据，DSH 只校验格式，不做恶意代码检测；目录只包含打包时镜像上已有的版本。GitHub 重建按 jsDelivr 目录页显示的大小校验（两位小数），能发现截断或替换，发现不了改写；jsDelivr 只按 tag 或 branch 提供仓库，不认 commit SHA，所以重建出的目录不像索引里的 `git` 条目那样固定在不可变版本上。
