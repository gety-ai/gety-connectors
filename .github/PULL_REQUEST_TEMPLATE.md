<!--
This template is for registering a new community connector in
`community/<id>.json`. Any other pull request: delete all of this.
Read CONTRIBUTING.md first: https://github.com/gety-ai/gety-connectors/blob/main/CONTRIBUTING.md

本模板用于在 `community/<id>.json` 中登记新的社区连接器。其他 PR 请删除全部内容。
请先阅读 CONTRIBUTING.md。
-->

## About the connector / 连接器简介

- **What it indexes / 索引的内容:**
- **npm package and registered version / npm 包名与登记版本:**
  `<package>@<version>`
- **Source repository / 源码仓库:**
- **Minimum Gety version / 最低 Gety 版本:**

## Permissions / 权限说明

<!--
List every permission the connector declares in its `gety.permissions`
(`net`, `read`, `write`, `env`, ...), why it needs each one, and whether any
data leaves the user's machine. Connectors without `permissions` run with full
permission mode: say so, and why.

列出连接器在 `gety.permissions` 中声明的每一项权限（`net`、`read`、`write`、
`env` 等），说明为什么需要，以及是否有数据离开用户的电脑。没有声明
`permissions` 的连接器会以完全权限模式运行：请说明这一点和原因。
-->

## Checklist / 自查清单

- [ ] The file is `community/<id>.json`, where `<id>` is the manifest `id`, and
      it holds only `package`, `version` and `author.github`.\
      文件是 `community/<id>.json`，`<id>` 是 manifest 的 `id`，且只包含
      `package`、`version` 和 `author.github`。
- [ ] `version` is the exact published npm version, not a range or a tag.\
      `version` 是 npm 上已发布的确切版本，不是版本范围或标签。
- [ ] I installed `<package>@<version>` from npm in Gety and ran it against real
      data.\
      我已在 Gety 中从 npm 安装 `<package>@<version>`，并用真实数据运行过。
- [ ] The npm package and the source repository have a license (a `LICENSE` file
      and the `license` field in `package.json`).\
      npm 包和源码仓库都带有许可证（`LICENSE` 文件，以及 `package.json` 的
      `license` 字段）。
- [ ] `author.github` is my own GitHub user or organization name.\
      `author.github` 是我自己的 GitHub 用户名或组织名。
- [ ] `deno fmt` and `deno task community:check` pass locally (the registration
      file uses tabs, as the other files in `community/` do).\
      本地 `deno fmt` 和 `deno task community:check` 均已通过（登记文件与
      `community/` 下其他文件一样使用制表符缩进）。
