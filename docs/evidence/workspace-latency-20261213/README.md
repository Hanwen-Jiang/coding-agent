# 新账号工作区与开会话 · 2026-12-13

## 本地 Web 对照

固定相邻 Runtime 源码 `a644190f`，使用 Go coding-web、HTTP 202 操作日志、PostgreSQL 17.10、Temporal CLI 1.9.1、Python 3.13.14 Worker、真实本地 Sandbox Service 和 Rust sandbox-agent。采用 local + archive 和 mock 模型。每组独立启动栈，在 5 个新租户上用开发登录依次创建 CI 修复示例、打开会话、创建空 multi、复制空 multi。每次 POST 都用同一幂等键再提交一次，随后按相应版本的前端间隔轮询。计时从第一次 POST 到取到最终响应，含重复提交。没有提交模型任务。

| 可见结果 | [线上旧版 4960ad5](web-e2e-baseline.json) | [线上候选 4960ad5 加本次补丁](web-e2e-candidate.json) |
|---|---:|---:|
| 示例创建中位数 | 1,037.85 ms | 575.37 ms |
| 示例开会话中位数 | 1,040.52 ms | 266.72 ms |
| 每个租户两步相加后的中位数 | 2,074.17 ms | 841.35 ms |
| 空 multi 创建中位数 | 1,025.34 ms | 270.45 ms |
| 复制空 multi 中位数 | 1,037.55 ms | 570.66 ms |
| 四种操作的 HTTP 201 结果 | 20/20 | 20/20 |
| 客户端状态请求 | 56 | 67 |
| 同键重复请求复用操作 ID | 20/20 | 20/20 |
| 两个 Python 文件逐字节一致 | 10/10 | 10/10 |
| 外租户列仓返回 404 | 10/10 | 10/10 |

前端节奏由 [HTTP 驱动脚本](web_e2e.py) 模拟，真实浏览器另走交互回归。两组运行有先后顺序，旧版先跑。候选同时改了 Web 首次查询和双层轮询，不能将全部收益归给某一层。短任务更快可见，状态请求有增加。长期运行仍回到 500 ms 间隔。另一次[独立候选冒烟](web-e2e.json)的会话中位数为 269.25 ms，没有并入上表。与远程对象存储、GitHub 授权、真实大仓克隆等线上延迟分开解释。

## 防回归

- 首次新建 multi 时不先读空列表。成功后用 AttachRepo 已返回的工作区仓库清单初始化草稿。有旧响应缺清单时仍可读取。中英文桌面和 390 像素手机视口下，第二个仓库首次挂载失败并重试，四组均只有一次项目创建、三次挂载和一次重试对账，没有重复挂第一个仓库。
- 仓库选择器按页读取。搜索会继续取后面的页，保留平台的页数上限、自己的仓库优先、读写权限和手填 URL。移动端覆盖了第二页失败、重试、跨页去重、第三页搜索和已选项保留。未指定 page 的调用仍得到原数组。
- 首次提交先落盘，再发 Start。恢复时仍查询原操作。会话错误使用 Runtime 的稳定错误码翻译，保留 HTTP 状态。[四副本同键压力回归](web-concurrency.json)使用进程内模拟下游，200 并发，14,000/14,000 请求成功，其中 2,000 次重复提交只执行一次 Start。该数据不能用于估算生产 QPS。
- 主分支 `go build ./...`、`go vet ./...` 和设置 Chrome 后的 `go test -count=1 ./...` 通过。生产组合另跑了多仓选择、部分失败重试、页面布局、会话报错和重启恢复等关键测试。网页实际登录页已在浏览器确认，未使用个人登录态发送消息。

## 复跑与发布

相邻检出 coding-agent、agent-runtime。使用 Runtime 项目的虚拟环境、本机 temporal、Rust sandbox-agent，以及一次性 PostgreSQL 非超级用户测试库，连接参数通过环境提供。脚本调用 dev stack 的临时 schema 机制。不要使用生产库。以下命令在 agent-runtime 根目录运行，`WEB` 指向待测 coding-agent 目录，脚本用测试栈新生成的开发登录配置，输出仅包含时延、状态和核对结果。

```sh
export PATH="$PWD/.venv/bin:$PATH"
export AR_SANDBOX_AGENT_BIN="$PWD/target/release/sandbox-agent"
export PYTHONPATH="$PWD/tests/e2e"
python ../coding-agent/docs/evidence/workspace-latency-20261213/web_e2e.py "$WEB"
```

旧版加 `--legacy`。在 coding-agent 目录运行 `AR_RUN_CONCURRENCY_BENCH=1 go test -count=1 ./internal/server -run '^TestWorkspaceHighConcurrencyBenchmark$' -v` 可复跑同键压力场景。

[Web 镜像流水线](https://github.com/Hanwen-Jiang/coding-agent/actions/runs/49049936828)在 checkout 私有 Runtime 时缺少输入，原 main 也有同样问题。本次发布没有修改凭据或工作流。为避免同时发布独立的 UI 改版，使用现网 `4960ad5` 源码叠加 `git diff --binary e5d7ac8 b63e779 -- internal`，核对所有变更文件与 `b63e779` 字节一致。用相邻 Runtime 的 Go 依赖交叉编译 linux/amd64 静态二进制，保留原镜像其余内容。两个节点的本地镜像都核对为同一 ID。未将这个组合推送到公共镜像仓库。

- 已发布 `ghcr.io/agentruntime/coding-web:ws-4960ad5-b63e779`，二进制 SHA-256 为 `1ca1c567c47eb50d1d9d54d966884b65d83dd4fc5d4951a9397e726f76528997`。入口脚本版本为 `13e2ae1cf2fa`。换节点或清理节点镜像缓存前要保留可重新导入的镜像。
- 发布时保留旧 Pod 到新 Pod 就绪，完成后恢复原 Recreate 策略。原镜像为 `ghcr.io/agentruntime/coding-web:main-4960ad5`。应用调度在 ar-node-1，Runtime 调度、线上实际分段和未通过的全仓 CI 见相邻仓库的 `docs/plan/evidence/workspace-latency-20261213/README.md`。
