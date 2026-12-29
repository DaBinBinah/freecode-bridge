<p align="center">
  <img src="https://raw.githubusercontent.com/DaBinBinah/freecode-bridge/main/page/icon.png" width="96" height="96" alt="freecode-bridge">
</p>
<h1 align="center">freecode-bridge</h1>

<p align="center">
  <a href="https://x.com/yedabinbinah"><img src="https://img.shields.io/badge/Follow-%40yedabinbinah-000000?style=for-the-badge&logo=x&logoColor=white" alt="Follow @yedabinbinah on X"></a>
  <a href="https://github.com/DaBinBinah"><img src="https://img.shields.io/badge/GitHub-DaBinBinah-181717?style=for-the-badge&logo=github&logoColor=white" alt="GitHub DaBinBinah"></a>
</p>
<p align="center">👋 作者 <b>DaBin</b>，欢迎在 X（推特）关注我，第一时间获取插件更新，也欢迎交流和反馈！</p>

## 项目说明

12 月 25 号上线的 V1.0 版本，这个反代插件保留了广告功能，因为广告是 Freecode 的收入来源。

12 月 29 号，创始人在推特直接联系了我。我们沟通下来，我觉得这个人也很真诚。因为虽然说也有广告，但是广告不是在客户端直接呈现的话，广告主这边是不会给他广告费用的。所以今天开始，把这个插件改成 MCP 调用方式。MCP 与反代不一样，MCP 工具是模拟网页操作 AI。

## 简介

用自己的 [Freecode](https://freecode.sh) 桌面端，给 Magpie 里的 Claude Code、Codex 等编程软件回答问题。**点一下“连接 Freecode”，剩下的插件自动完成。**

> **Unofficial plugin.** One click connects your own Freecode desktop app. The plugin types each task into a chat there, and the answer comes back over a local MCP server. Sign-in, quota and sponsor cards stay in the official app.

## 使用方法

需要先安装并登录 [Freecode 桌面端](https://freecode.sh/download)。

1. **安装插件**，然后登录，提示输入时填 `local`：

   ```bash
   magpie plugin add freecode-bridge
   magpie plugin login freecode
   ```

2. **点一下连接**：点 Magpie 侧边栏的 **freecode-bridge**，再点 **连接 Freecode**。插件会自动打开 Freecode、添加 MCP，大约十几秒。想确认通不通，可以点 **测试一下**。
3. **选择模型**：在 Magpie 里选 freecode 的模型，就能用了。

| 模型 | 说明 |
| --- | --- |
| `desktop` | 用 Freecode 里当前选中的模型 |
| `deepseek-4.1-flash`、`muse-ember-1.1` 等 | 自动切换到对应的模型，以 Freecode 里实际有的为准 |

以后 Freecode 没打开时，插件会在需要时自动打开它。如果是自己先打开的 Freecode，要到插件页面再点一次连接，插件会重启它。

### 不经过 Magpie

插件页面的“高级设置”里有 OpenAI 兼容的接口地址和 API Key，可以填到 Cherry Studio 等软件。没有 Magpie 时，在插件目录运行 `npm start` 即可启动本机服务。

## 工作方式

```text
编程软件 → Magpie → freecode-bridge（本机） → 在 Freecode 里发一条消息
                              ↑                          ↓
                              └──── MCP 交回答案 ←── Freecode 对话
```

1. 编程软件每发来一个请求，插件就在 Freecode 里发一条消息，内容较长时由对话通过 MCP 读取。
2. 对话写好回答，通过 MCP 交回，然后停下。没有任务时 Freecode 完全空闲，不耗额度。
3. 需要读写文件或运行命令时，对话会请求编程软件提供的工具，由编程软件执行。

插件不读取 Freecode 的登录信息，也不直接请求 Freecode 的接口。

## 使用须知

- **Freecode 窗口请保持打开，不要最小化。** 窗口被完全挡住时任务也能完成，但赞助卡片不会正常显示，而它是 Freecode 的收入来源。
- **一次只跑一轮。** 上一轮完全结束后才会发下一条，连续提问时可能要多等半分钟左右。遇到“请求太快”的提示，插件会等一会儿再试，最多两次，不会硬冲。
- **插件会操作 Freecode 界面。** 发任务的一两秒里请不要点它。输入框里有你没发出去的内容时，插件不会动它，会提示你先处理。
- **建议在 Freecode 里选 Ask for approval。** 插件要求对话不用自己的文件和终端工具，但模型不一定每次都遵守。插件不会改动你的审批设置。
- **回答不是逐字出现的。** 每段内容写完后才会一起送到编程软件。
- **只支持文字。** 图片和文件会替换成一行说明。
- **用量是估算值。** Freecode 不提供实际 token 数，剩余额度请在 Freecode 里查看。
- Freecode [条款](https://freecode.sh/terms)允许通过受支持的功能进行普通自动化，禁止屏蔽或绕过广告、轮换账号和转售。本插件是非官方项目，请只用自己的一个账号，风险自担。

## 常见问题

**提示“没找到按钮，或者它被弹窗挡住了”**
看一下 Freecode 窗口，关掉弹窗后重试。Freecode 更新后界面可能有变化，仍然不行请[提 issue](https://github.com/DaBinBinah/freecode-bridge/issues)。

**提示“Freecode 停下了，但没有交回结果”**
后面会带上 Freecode 界面显示的原因，例如额度用完。在 Freecode 里处理后再试。

**自动连接不成功**
打开“高级设置”，按里面的 Name 和 Server URL，在 Freecode 的 Plugins → Add MCP server 里手动添加，类型选 HTTP，再点一次连接。

**端口被占用**
默认端口是 14336。在插件选项里修改 `port` 并重载插件，再点一次连接。

## 安全

- 服务只监听 `127.0.0.1`，并校验 Host、来源和密钥。
- 连接后，Freecode 会开启只限本机访问的调试端口（29336），插件用它来操作界面。这期间本机的其他程序也能访问这个端口，请不要在不可信的电脑上使用。正常退出再打开 Freecode，端口就会关闭。
- MCP 地址里含有随机密钥，请勿分享。密钥保存在 `~/.config/freecode-bridge/`，仅本人可读。
- MCP 只提供 `get_task` 和 `submit_result` 两个工具，不能读写文件或运行命令。
- 提示词和相关代码会发给 Freecode 及其模型服务。请勿发送密钥等敏感信息，并留意账号的 Data licensing 设置。

## 开发

无第三方依赖，无需构建，Node ≥ 22。

```bash
npm test
```

## Author

Made with ❤️ by **DaBin**. Questions, bug reports and ideas are welcome. Say hi on [X](https://x.com/yedabinbinah) or [open an issue](https://github.com/DaBinBinah/freecode-bridge/issues).

- GitHub · [@DaBinBinah](https://github.com/DaBinBinah)
- X (Twitter) · [@yedabinbinah](https://x.com/yedabinbinah)

作者 **DaBin**，欢迎在 GitHub 或 X（推特）上找我反馈问题、交流想法，我会持续更新。也可以直接[提 issue](https://github.com/DaBinBinah/freecode-bridge/issues)。如果这个项目帮到了你，欢迎点个 ⭐。

## License

MIT
