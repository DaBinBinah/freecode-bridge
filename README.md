# Freecode Bridge

Magpie 的非官方 freecode 供应商插件。Claude Code、Cherry Studio 和 OpenCode 等工具连接 Magpie，由 Magpie 转换 OpenAI 和 Anthropic 请求。插件负责设备登录、动态模型、额度和赞助侧栏。

**默认运行离线演示。使用非官方接入时，账号风险由使用者自行承担。** 真实适配层通过了本地协议测试，尚未使用生产账号联调。两个参考项目使用的 CLI 标识没有随插件预填。需要 freecode 确认可使用的 OAuth 客户端 ID、桌面侧栏展示位置及上报规范。配置 ID 本身不能保证服务端接受该接入方式。

## 用本机模拟后端试用

在终端运行以下命令。已添加过插件时跳过第一行。

```sh
magpie plugin add freecode-bridge
magpie plugin login freecode-bridge
```

从源码安装时，在仓库根目录使用 `magpie plugin add "$PWD"`。

演示登录填 `demo`。在 Magpie 侧栏中打开 Freecode Bridge，保持卡片可见，选择 `freecode-bridge/demo-chat` 或 `freecode-bridge/demo-coder`。演示回复和赞助商均为虚构。面板只监听本机，默认端口为 `14337`，工具应连接 Magpie 网关。

![演示面板](https://raw.githubusercontent.com/DaBinBinah/freecode-bridge/main/docs/panel-zh.png)

## 连接自己的 freecode 账号

1. 先阅读 [freecode 服务条款](https://freecode.sh/terms)、[隐私政策](https://freecode.sh/privacy) 和 [赞助说明](https://freecode.sh/how-its-free)。在 [官方账户设置](https://freecode.sh/account/settings#privacy-heading) 选择数据许可和广告分享。插件只记录你是否确认完成选择，不会代你接受条款、提交授权或修改官网偏好。
2. 在 Magpie 插件选项里设置以下 JSON，替换客户端 ID。也可通过 `magpie plugin options freecode-bridge '<JSON>'` 设置，或给插件宿主设置 `FREECODE_BRIDGE_BACKEND=freecode` 和 `FREECODE_BRIDGE_CLIENT_ID`。插件选项优先。不要在这里填写密码、令牌、Cookie 或私钥。

   ```json
   {
     "backend": "freecode",
     "clientId": "<freecode 确认可用的客户端 ID>",
     "port": 14337
   }
   ```

3. 重启插件宿主。之前只用过演示账号时，先在 Magpie 移除该演示登录。运行 `magpie plugin login freecode-bridge`，选择已完成条款和数据选项确认，在打开的 freecode 网页核对设备码并登录。选择取消不会启动设备授权。
4. 刷新 Magpie 的模型列表，使用实际出现的 `freecode-bridge/<模型 ID>`。保持侧栏可见。从其他编辑器发起请求后，如面板已打开但失焦，请在 5 秒内切回并点击面板。插件在检查额度和获取赞助卡片后才会发送模型请求。

每次只使用一个账号。遇到额度用尽或限流时插件会提示并停止，避免在 Magpie 中为该供应商配置多个账号或带故障切换的路由组。主动更换账号时先注销原账号并重启插件宿主。切回离线演示可把选项改为 `{"backend":"mock","port":14337}` 后重启并重新做演示登录。

## 展示、隐私和限制

- 插件使用设备授权和 DPoP。Magpie 或 OpenCode 在本机保管访问令牌、刷新令牌和登录私钥。插件在到期前两分钟尝试续期。不要分享宿主的登录存储。不会读取其他应用的登录缓存、冒用设备指纹或自动换号。
- 登录、模型、额度和对话请求只发往固定的 freecode 域名。侧栏不接收登录凭据或展示令牌。图片、展示跟踪和用户点击的目标可能位于赞助商域名。
- 请求普通赞助卡片时会向 freecode 发送最近一条用户文本的前 4,000 个字符及窗口尺寸。会尽量遮盖常见密钥格式，不能保证移除所有敏感数据。不要提交凭据或未经授权的代码。赞助字段不拼接进模型输入、回复或项目文件。
- 真实模式每个请求单独获取卡片。页面在前台、素材加载成功、至少一半卡片连续可见一秒，且展示上报成功，才会转发对话。关闭、失焦或心跳过期时拦截。使用同一展示令牌的请求在本进程内去重至令牌过期，不对失败的展示自动补报。已开始返回的对话流不因切走面板而截断。
- 当前适配桌面版普通卡片和部分 Gravity 事件。需要独立 SDK、特殊交互或多张卡片的返回、无填充、过期卡片和失败上报都会阻止对话。桌面版行为可能变化，第三方展示标准有待确认。遇到设备验证、授权拒绝或不支持的卡片，请使用 [freecode 官方客户端](https://freecode.sh/download)。
- 模型列表与 [额度](https://freecode.sh/docs/usage-limits) 从服务端读取，缺失额度不会显示为零。支持文本、工具调用、流式与非流式 Messages。图片和文件输入暂未开放。

## 开发和验证

```sh
npm run check
npm test
bun test test/
```

测试只使用合成凭据和本机替身。生产联调仍需核对设备授权、模型权限、赞助素材和统计、数据选择及额度响应。不要把测试展示发给线上广告服务。

实现参考了 [dia-bridge](https://www.npmjs.com/package/dia-bridge) 的供应商结构、[Manarouter](https://github.com/RobertoTornel/Manarouter) 的授权和额度逻辑，以及 [SullensCR/freecode-bridge](https://github.com/SullensCR/freecode-bridge) 展示的 Messages 协议。后者未列出开源许可，本项目独立实现。插件宿主协议见 [Magpie 文档](https://usemagpie.ai/docs/plugins)。
