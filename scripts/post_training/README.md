# Track 3 Post-Training: Multi-Turn Loss-Masked Coding RFT

本目录存放 `coding-agent` Track 3 的全部后训练数据清洗、Observation Loss Masking 状态机、RTX 4080 4-bit QLoRA 训练、`:18000` `vLLM` 子任务路由留出评测与单元测试脚本。

## 目录结构

- `export_rft_trajectories.py`: 多轮工具交互轨迹生成、沙箱重跑验证与 4 道硬过滤（`mini50.ids` + `init-50.ids` 双重防污染防火墙、测试文件 SHA-256 防篡改、负反馈降级、死循环剪枝），输出至 `/home/hanwen/ml-lab/runs/track3-coding-agent/datasets/`。
- `loss_mask_collator.py`: 针对 Qwen2.5-Coder / Qwen3 ChatML 的精确状态机分词掩码器，确保 `system` / `user` / `tool` 返回内容全置 `labels = -100`，仅对 `assistant` 思考、`tool_calls` 与交付正文及 `<|im_end|>` 计算交叉熵。
- `train_coding_rft.py`: RTX 4080 4-bit NF4 QLoRA 多轮 RFT 训练脚本（支持 `--mode assistant_only` 与 `--mode full_loss` 消融对照，并可选合并权重到 `/home/hanwen/ml-lab/runs/track3-coding-agent/coder-rft-merged/`）。
- `eval_subtask_routing.py`: 在 `with-gpu-lock.sh` 下拉起 `:18000` `vLLM`，在 30 道未见过独立仓库修补任务 + 20 道 BFCL 风格工具 Schema 与反幻觉回归上评测 Zero-shot / Full-loss SFT / Loss-Masked RFT，并将真实候选指标导入 `#/admin` 验证 Promote/Rollback。
- `tests/`: `pytest` 单元测试（污染拦截、测试篡改拒收、死循环剪枝、逐 token `labels = -100` 掩码断言）。

## 常用命令

```bash
# 1. 运行 Python 单元测试（纯 CPU）
/home/hanwen/ml-lab/.venv-train/bin/python -m pytest scripts/post_training/tests/ -v

# 2. 导出并清洗多轮 RFT 数据集（纯 CPU）
/home/hanwen/ml-lab/.venv-train/bin/python scripts/post_training/export_rft_trajectories.py

# 3. 预拉取基座权重到 WSL2 原生盘缓存（纯 CPU/网络）
/home/hanwen/ml-lab/bin/prefetch-hf-via-modelscope.py Qwen/Qwen2.5-Coder-7B-Instruct

# 4. 加锁运行 Loss-Masked RFT 训练与 Full-Loss 消融（GPU0）
ML_TRACK=track3-coding-agent /home/hanwen/ml-lab/bin/with-gpu-lock.sh \
  /home/hanwen/ml-lab/.venv-train/bin/python scripts/post_training/train_coding_rft.py --mode assistant_only --merge-merged

ML_TRACK=track3-coding-agent /home/hanwen/ml-lab/bin/with-gpu-lock.sh \
  /home/hanwen/ml-lab/.venv-train/bin/python scripts/post_training/train_coding_rft.py --mode full_loss

# 5. 加锁运行 :18000 vLLM 留出评测（GPU0，结束自动清理显存）
ML_TRACK=track3-coding-agent /home/hanwen/ml-lab/bin/with-gpu-lock.sh \
  /home/hanwen/ml-lab/.venv-vllm/bin/python scripts/post_training/eval_subtask_routing.py
```
