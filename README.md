# Smart Range / 智能分段

FluxDown HTTP Range 能力增强插件。无需修改下载引擎，无第三方运行时或 npm 依赖。当前为 0.2.2，最低 FluxDown 0.6.14。

## 安装 / Install

下载 [插件包](https://github.com/Ancho5515/fluxdown-plugin-smart-range/releases/tag/v0.2.2)，在 FluxDown 设置 → 扩展 → 插件 → 本地安装，授权 `intercept` 与 `tasks`。也可以在开发模式下选择仓库的 `plugin/` 目录。正式安装时宿主仅允许公网 HTTP(S) 探测。

## 使用

1. 对陌生网站默认不发送额外请求。无需提前暂停：可以在普通 HTTP 文件下载过程中右键尝试。
2. 任务右键选择「尝试多线程（可能重下） / Try (may restart)」，或在任务详情 Smart Range 页签点击按钮。插件会暂停正在运行的任务并恢复，在 prepare 阶段主动发出 `Range: bytes=0-1023`，检查 206 和 Content-Range。
3. 成功则声明 ephemeral、rangeSupported、totalBytes，保留用户线程数及引擎自适应调度；按协议、精确主机和文件所在目录学习。下一次同目录的新文件自动重新探测。
4. 200/416、无效 206 等确定性失败移除规则；网络错误/其他状态退回原生，30 分钟冷却，连续三次失败移除。30 天未成功验证自动过期。侧栏 Smart Range 可查看和删除规则。
5. 未手动授权的正常断点续传、疑似签名查询参数或凭据、非 GET、非 HTTP、改写过的 URL、自定义请求头或禁用 TLS 校验的任务保持原有策略。不会直接删除文件、修改数据库或突破并发上限。手动授权已有进度的任务时，原生引擎可能从零重新规划和下载；若探测失败或已知文件大小不一致，则不应用补丁，交还原生续传策略。

## 下载中尝试多线程（Issue #1）

从 v0.2.0 起，不需要预先暂停任务。正在下载、已暂停且存在进度的普通 HTTP 任务，均可手动选择「尝试多线程（可能重下）」。

- 菜单文字明确提示可能重下；主动选择即授权本次原生重规划，不代表保证无损切换。
- 正在下载的任务先暂停，再复查状态、URL 与进度，确认后恢复并在 prepare 阶段验证 Range。
- 探测成功且已知总大小一致时提交 Range 提示；探测失败、大小不一致时不提交补丁，交还原生策略。
- 插件不直接删除临时文件、不修改下载数据库；是否能复用已有分段由原生引擎决定。普通续传不自动触发此操作。

实现提交：[9f97a77](https://github.com/Ancho5515/fluxdown-plugin-smart-range/commit/9f97a774fa44eb57ce0839a95a3f1af116541708)；[v0.2.0 发布](https://github.com/Ancho5515/fluxdown-plugin-smart-range/releases/tag/v0.2.0)；[CI 测试记录](https://github.com/Ancho5515/fluxdown-plugin-smart-range/actions/runs/49127974668)。

真实客户端验收仍待完成：对已下载一部分的公开大文件使用上述菜单，查看插件 206 日志、引擎实际连接数及最终文件 SHA-256；另测 Range 探测失败时的原生回退。允许从零重下，无损转换不是本版本的承诺。

## 风险和边界

Range 请求确实会额外访问目标站点。首次手动尝试表示用户确认该链接可重复请求。普通统计参数和公开下载参数可自动学习；未知参数只允许用户明确手动尝试，不自动学习、不修改已有规则。查询参数原样保留。常见签名、Token、鉴权参数仍被拒绝。即使无 query 的链接也可能是一次性的；请勿对私密/限次数/签名路径授权。规则按目录而不是整个域名学习，且每次重新验证。仅接受大于等于 2 MiB 的非 HTML/JSON 文件。宿主 fetch 最多缓冲 8 MB；若服务器忽略 Range，可能读取多于 1024 字节。插件无独立代理、无遥测，不记录完整 URL、凭据或请求体；规则目录保存在插件本地 KV 中。并发更新同一存储桶受宿主 KV 无原子 CAS 限制，极端并发时可能丢失学习记录（不影响文件数据）。`ephemeral` 会跳过宿主元数据探测，因此只对明确手动授权的已有进度任务启用，普通续传仍不自动干预。原生引擎已有分段记录时可能复用，无分段记录时从零规划；不能保证无损切换。手动探测普通可学习链接遇到特定临时网络异常时最多额外重试一次，403/429、TLS 和网络守卫拒绝不重试；最终失败时交还原生引擎，不主动重试整个下载任务、删除或改变请求地址；不保证任意 CDN 都能并行下载。

## 版本记录

- 0.2.2：为官方市场首次登记发布正式 Release，CI 使用与市场一致的官方 SDK 0.7.0 验证实际插件包；下载功能与 0.2.1 相同。

- 0.2.1：修复 v0.2.0 安装清单的菜单标题超长（42 字符，宿主限制 40）；缩短标题并保留重下警告，增加构建及回归校验。功能逻辑不变。v0.2.0 请勿安装。

- 0.2.0：允许对正在下载或已暂停且有进度的任务手动探测，明确提示可能从零重下；暂停后重新核对任务，文件大小不一致则不应用补丁；普通续传不自动干预。修复详情视图按钮事件识别。无损切换仍受宿主能力限制。

- 0.1.5：使用与已验证 Docker curl 命令相同的 1024 字节 Range 探测；记录 HTTP 状态、脱敏网络错误分类及耗时；手动可学习链接遇到短暂传输故障最多重试一次。

- 0.1.4：不再拒绝所有查询参数。允许普通统计和下载参数；未知参数仅手动探测、不自动学习；保留疑似签名/鉴权参数保护。增加查询参数回归测试。

- 0.1.3：修复 URL 中普通空格与百分号编码的兼容，细化 URL 与请求资格诊断；保持签名链接和凭据保护。新增实际 Docker Desktop 下载地址回归测试。

- 0.1.2：允许零字节的等待任务直接授权；增加命令、拒绝原因及探测阶段日志。
- 0.1.1：修复拦截器脚本在 FluxDown 安装校验时访问未注入的 `flux` 对象导致安装失败的问题；增加无宿主上下文求值和运行期注入回归测试。
- 0.1.0：初始预览版（存在上述安装缺陷，请勿使用）。

## 插件市场发布

插件 identity 固定为 `ancho5515@smart-range`，源码和发布包均在本仓库。首次收录需通过 [官方插件索引](https://github.com/zerx-lab/fluxdown-plugin-index) 的登记 PR；后续由索引自动收录本仓库更高版本的 Latest Release。CI 在 PR 中测试并验证实际打包文件，合并至 main 后才发布非预发布版本。不替换已有 Release 附件，不改变 identity，不新增插件运行时依赖。首次市场收录及真实客户端下载完整性验收状态以对应 Issue 为准。

## 开发和测试

`node --test tests/core.test.cjs`：使用模拟宿主验证逻辑；`python3 scripts/build.py`：零依赖构建根目录 manifest 的 fxplug。当前尚未在真实 FluxDown 桌面宿主安装验收；欢迎报告日志（先脱敏）与复现步骤。API 依据 [v0.6.14 拦截器文档](https://github.com/zerx-lab/FluxDown/blob/v0.6.14/website-v2/src/content/docs/zh/plugins/interceptors-guide.md) 和 [UI 指南](https://github.com/zerx-lab/FluxDown/blob/v0.6.14/website-v2/src/content/docs/zh/plugins/ui-guide.md)。

## English

Opt in from a running or paused HTTP task; the native engine may restart from zero. The plugin requests the first 1024 bytes, checks status 206 and a valid Content-Range, then learns the exact origin/directory and supplies a verified size/Range hint. Each future new file is revalidated. Failed checks fall back to the native engine; hard negatives remove rules, transient failures cool down and are evicted after three failures. Signed, authenticated, ordinary unrequested resumes and unsupported requests are left alone. No direct file deletion or database edits. See the Chinese section for limitations.

MIT License.
