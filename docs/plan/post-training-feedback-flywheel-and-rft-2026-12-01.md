# Track 3 Plan：`Coding Agent` 反馈数据飞轮、多轮 Loss-Masked RFT 与 `#/admin` 模型候选治理

> 状态：待执行（2026-12-01 制定，作为 `feat/post-training-flywheel` 分支实施蓝图）
> 并发总纲：[post-training-plan/README.md](../../../post-training-plan/README.md) · 硬件与 GPU 互斥规范：[gpu-lock-and-env-spec.md](../../../post-training-plan/gpu-lock-and-env-spec.md)

---

## 1. 业务问题与架构契合点

当前 `coding-agent`（`code.cgent.link`）已经上线了完整的数据采集与自进化治理基础设施（见 `docs/plan/maturity-admin-and-coding-dance-plan-2026-11-25.md` 与 `career/8-legged/评测实验/README.md`）：
- Wave 2 前端已落地消息 `/feedback` 持久化、`coding_agent.answer_feedback` OTel 坏例 span 与 `CD-ENTRY-V1` 伴学 `hint-reveal`；
- `#/admin` 管理员控制台已实现基于 `BindPlatform("evolution")`（迁移 `301`）的 `evolution_candidates` 审阅、Promoted 与 Rollback 治理闭环。

但目前的“自进化”**只停留在 Prompt / Skill Unified Diff 层面**，还缺最后一块拼图——这也是百度（`代码智能体大模型架构 J101404`）、小红书（`Agent 数据工程 #49`）、字节/蚂蚁 Coding Harness 岗位重点追问的核心问题：
1. 如何将多轮工具交互轨迹（`repo_read` / `repo_grep` / `apply_patch` / `shell_run`）经过 **确定性测试核验 + 测试文件哈希防篡改 + 死循环坏步剪枝** 后，转化为高质量 **多轮拒绝采样微调（Agentic RFT）** 样本？
2. 多轮对话 SFT 时如何实现 **精确的 Observation Loss Masking**（只训练 `assistant` 思考与 `tool_call`，把大段文件源码、grep 列表和终端日志全部置 `labels = -100`，防止模型拟合环境噪声与输出幻觉）？
3. 如何把微调出的轻量子模型作为 `cand-coder-*` 候选接入 **`#/admin` 控制台**，按既有的 `RBAC + 指标门槛` 完成人工审核、Promote（路由为子任务低成本执行器，呼应 `8-legged/实验复盘/SWE按子任务路由.md`）或 Rollback？

---

## 2. 本仓库硬性约束（严格遵守 `CLAUDE.md` 与 `AGENTS.md`）

1. **严格的 Runtime 边界**：`coding-agent` 只是应用与治理控制面。所有工作区读写必须走 Workspace API，Task 执行必须走 Task API；Registry 操作经由既有内部端口 `8092` 与 `adminops` 包完成，**绝不在这里旁路调 Runtime 内部数据库或 Worker**。
2. **零新增 Go 外部依赖**：后端仅使用标准库、`libs/go-core`、`pgx` 与 `Gin`；HTTP 响应继续走 `writeJSON`/`readJSON`/`writeMsg` + `no-store`，严禁 `gin.Default()` / `c.JSON()` 泄露请求头或令牌。
3. **严格 CSP 与 100% 双语一致**：`internal/web/static/` 不得使用内联脚本与内联样式（`style-src 'self'; script-src 'self'`）；所有新增 `#/admin` 界面文案必须同时更新 `internal/web/static/i18n.js` 中英文双词典；服务端消息同步写入 `internal/server/messages_en.go`，保证 `TestEveryMessageHasEnglish` 全绿。
4. **SWE-bench 零污染红线（一票否决）**：
   - RFT 训练轨迹的原始仓库与任务 **绝对禁止** 与 `agent-runtime/docs/plan/evidence/swe-mini50-20261121/mini50.ids` 或 `init-50` 存在任何 `repo` / `instance_id` 重叠！
   - 训练轨迹统一采集自完全独立隔离的开源任务集（如 `SWE-smith` / `SWE-Gym` 开源修复样本 + `internal/samples` 扩展新构 CI 样本），`Mini-50` 只作冻结最终评测。
5. **环境路径与 Git 规范**：
   - Python 数据清洗与训练脚本使用 `/home/hanwen/ml-lab/.venv-train` 与 `with-gpu-lock.sh`（`ML_TRACK=track3-coding-agent`），**禁止把权重和 `.venv` 放进 `/mnt/e`**；
   - 分支 `feat/post-training-flywheel`；提交遵循 `AGENTS.md`（Author `hanwen-jiang <haven-just@qq.com>` + 11 个指定账号中随机选 1 个 `Co-authored-by`）。

---

## 3. 模块设计与文件落点

```text
coding-agent/
├── docs/plan/
│   └── post-training-feedback-flywheel-and-rft-2026-12-01.md
├── internal/adminops/
│   ├── store.go                 # 扩展 EvolutionCandidate 支持 kind="model_profile_post_train"（带 metrics_json / adapter_ref / base_model / eval_set_hash）
│   ├── store_test.go            # 单测：租户隔离、指标不足/污染标记者拒绝 Promote、Promote/Rollback 原子状态机
│   └── export_trajectories.go   # 只读导出脱敏后的会话 feedback + PR采纳 + 轨迹元数据 JSONL（带租户与密钥剥离校验）
├── internal/server/
│   ├── admin.go                 # 扩展 /api/admin/v1/evolution/candidates 与新增只读 GET /api/admin/v1/evolution/trajectories/export
│   ├── messages_en.go           # 新增中英文服务端文案映射
│   └── admin_posttrain_test.go  # Gin 测试：非管理员 403、未登录 401、脱敏/CSP/双语一致性校验
├── internal/web/static/
│   ├── admin-ui.js              # #/admin Evolution 列表支持按 kind 筛选与展示后训练候选基准对比表（Zero-shot vs RFT）
│   ├── admin-ui.css
│   └── i18n.js                  # 中英文双字典对齐新增键
└── scripts/post_training/
    ├── README.md
    ├── export_rft_trajectories.py  # 轨迹合成、污染防火墙(检查 mini50.ids)、测试哈希核验、死循环剪枝
    ├── loss_mask_collator.py       # 精确多轮 Assistant-Only Token Loss Masking（tool_output 全置 -100）
    ├── train_coding_rft.py         # RTX 4080 4-bit QLoRA 多轮 RFT（Qwen2.5-Coder-7B / Qwen3-8B，ctx 8192）
    └── tests/
        ├── test_trajectory_cleaner.py  # 测试 mini50.ids 拦截、test文件修改拒收、连续相同报错死循环剪枝
        └── test_loss_mask_collator.py  # 逐 token 断言：system/user/tool 区域 labels==-100，assistant+tool_call 区域保留真实 id
```

---

## 4. 核心技术设计

### 4.1 轨迹清洗与拒绝采样（RFT）管线（`export_rft_trajectories.py`）

针对多 Harness/多步 Coding Agent 场景，管线按四道硬过滤处理原始多轮 JSONL 轨迹：

1. **硬去污染过滤（Contamination Firewall）**：
   - 加载 `../agent-runtime/docs/plan/evidence/swe-mini50-20261121/mini50.ids` 及 `init-50` 列表，命中相同 `instance_id` 或同名仓同 Issue 的轨迹直接丢弃并计入审计日志。
2. **真验证与防改测试守卫（Outcome + Anti-Tamper）**：
   - 仅保留最终沙箱独立执行全量单测 `exit_code == 0` 且 **测试文件列表及 SHA-256 哈希在修复前后完全一致** 的轨迹（直接拦掉“靠删测试/改断言通过 CI”的假成功样本）；
   - 结合 `coding_agent.answer_feedback` 踩/赞信号：用户明确点踩或未采纳 Diff 的轨迹降级为负面诊断样例，不进正样本 SFT。
3. **Bad-Loop 剪枝与格式统一改写（Loop Pruning）**：
   - 把“无工具 Atomic 幻觉轮次”、“重复调用完全相同参数 `repo_read`”、“两次以上相同 `bad_structured_output` JSON 修复过程”从历史上下文中剔除，保留干净的 `定位 → 读符号 → 最小 patch → 运行定向+邻近回归测试 → 交付` 黄金链路；
   - 统一切齐标准 OpenAI / Qwen `tools` + `tool_calls` + `tool` 消息角色格式，截断过长命令行输出（保留头尾 + 错误关键行，确保整条轨迹控制在 **`≤ 12 turns`、`≤ 8192 tokens`**）。
4. **统计审计输出**：产出 `/home/hanwen/ml-lab/runs/track3-coding-agent/datasets/clean_stats.json`，详列 `raw_count`、`rejected_contamination`、`rejected_test_tamper`、`pruned_turns`、`final_kept_count`。

### 4.2 多轮交互核心难点：Token 级 Observation Loss Masking（`loss_mask_collator.py`）

> 面试高频追问：“多轮 Agent 工具调用微调如果直接拿整段对话算 Cross-Entropy 会出什么问题？”
> 答案：环境返回的 `repo_read` 代码全文和 `shell_run` 报错栈往往占整条轨迹 `75%–85%` 的 Token；如果不做 Mask，模型把大部分梯度浪费在背诵文件内容和沙箱报错原文上，不仅学不会决策，还会严重诱发“替环境输出伪造 `tool_output`”的幻觉。

**工程实现规格**：
- 不直接丢给通用黑盒胶水，显式编写针对 Qwen ChatML 模板（`<|im_start|>assistant\n...<|im_end|>`）与工具响应块（`<|im_start|>user\n<tool_response>...` 或 `tool` role）的状态机分词掩码器：
  1. 对一条多轮对话 Tokenize 后，定位每一段 `assistant` 回复起止边界（**包含** `<think>` 推理、`tool_calls` JSON 参数及最终交付文本，以及终止 `<|im_end|>`）；
  2. 所有 `system`、`user`、`tool` 返回的 observation tokens，其对应位置的 `labels[i]` **强制设为 `-100`**；
  3. 单元测试 `test_loss_mask_collator.py` 用 3 轮真实工具交互构造输入，逐切片反向解码检查 `labels != -100` 的区间：**必须 100% 为 Assistant 发言且零泄露任何一行模拟 `pytest` 标准输出**。

### 4.3 本机 `RTX 4080` RFT 训练配置（峰值显存 `~10.8–11.8 GiB`）

- 基座：`Qwen/Qwen2.5-Coder-7B-Instruct`（首选，代码专精）或 `Qwen/Qwen3-8B`（支持原生思考切换）；
- 配置：`Unsloth` 4-bit NF4 QLoRA（`r=16, alpha=32`）、`max_seq_length=8192`、`per_device_train_batch_size=1`、`gradient_accumulation_steps=8`、`epochs=2–3`、`lr=1.5e-4`（cosine warmup 5%）、`bf16=True`、`gradient_checkpointing="unsloth"`、`optim="paged_adamw_8bit"`。

### 4.4 `#/admin` 后训练模型候选治理闭环

复用 `Wave 3-A` 已建好的 `internal/adminops` 与 `internal/web/static/admin-ui.js`（最小增量改动）：
- 在 `evolution_candidates` 支持 `kind = "model_profile_post_train"`，保存 `{base_model, method ("rft"/"sft_dpo"/"grpo"), adapter_path, eval_set_hash, baseline_metrics, candidate_metrics, latency_p95_ms}`；
- 管理员在 `#/admin` 可并排对比基线模型 vs 后训练模型的多维核心指标（非仅单一通过率），确认通过门槛后点击 **Approve & Promote** 写回 `agent-runtime` Registry（`sys-evolution` / 子任务路由配置），一旦线上发现退步支持 **一键 Rollback**。

---

## 5. 分步并发执行与验收标准

### 阶段 1：CPU/Go/前端/数据开发（可与 Track 1 / Track 2 100% 并发）
1. 扩展 `internal/adminops` 与 `internal/server/admin.go`，补全 `i18n.js` 与 `messages_en.go` 双语键，运行全量 Go 测试（含 `TestEveryMessageHasEnglish`、`adminops_test.go`、CSP 静态检查）全绿；
2. 完成 `export_rft_trajectories.py` 与 `loss_mask_collator.py`，跑通 `pytest scripts/post_training/tests/`（包含污染拦截与 Token 级 `-100` 掩码断言），生成清洗报告 `clean_stats.json`。

### 阶段 2：GPU 训练（经 `with-gpu-lock.sh` 自动排队）
1. `ML_TRACK=track3-coding-agent /home/hanwen/ml-lab/bin/with-gpu-lock.sh /home/hanwen/ml-lab/.venv-train/bin/python scripts/post_training/train_coding_rft.py`（约 2–3 小时，观察 `train_loss` 与未屏蔽 `eval_loss` 曲线）；
2. 训练完即合并权重到 `/home/hanwen/ml-lab/runs/track3-coding-agent/coder-rft-merged/` 并释放锁。

### 阶段 3：与 `agent-runtime` 子任务路由联合评测（接续 `SWE按子任务路由.md`）
通过 `:18000` `vLLM` 将微调后的 7B/8B 编码执行子模型挂进 `sys-evolution` 子任务路由，在 **完全独立的新测试仓库集合 + `BFCL` 工具格式回归** 上对比：
- `Zero-shot Qwen2.5-Coder-7B / Qwen3-8B`
- `Full-loss SFT`（可选小样本对照）vs `Observation Loss-Masked RFT`
- 统计：**工具调用 Schema 合规率、多步文件定位-修补单步成功率、平均浪费轮次（无效 `repo_read`）、P95 延迟与每 Task 成本**；并将一条真实候选记录导入本地 `#/admin` 完成 `Promote` / `Rollback` 端到端界面截图与审计。

### 阶段 4：`8-legged` 归档与分支提交
- 在 `/mnt/e/workspace/career/8-legged/实验复盘/` 撰写复盘（衔接 `SWE按子任务路由.md` 叙事），按 `coding-agent/AGENTS.md` 提交至 `feat/post-training-flywheel`。
