#!/home/hanwen/ml-lab/.venv-train/bin/python
"""RTX 4080 4-bit QLoRA multi-turn Coding Agent RFT trainer with Observation Loss Masking.

Must be executed inside GPU lock:
  ML_TRACK=track3-coding-agent /home/hanwen/ml-lab/bin/with-gpu-lock.sh \
    /home/hanwen/ml-lab/.venv-train/bin/python scripts/post_training/train_coding_rft.py --mode assistant_only --merge-merged
"""

from __future__ import annotations

import argparse
import gc
import inspect
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

os.environ.setdefault("HF_HOME", "/home/hanwen/ml-lab/hf-cache")
os.environ.setdefault("HUGGINGFACE_HUB_CACHE", "/home/hanwen/ml-lab/hf-cache/hub")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

# Ensure local sibling import works regardless of cwd.
SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from datasets import Dataset  # noqa: E402
from peft import LoraConfig, PeftModel, get_peft_model, prepare_model_for_kbit_training  # noqa: E402
import torch  # noqa: E402
from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig, Trainer, TrainingArguments  # noqa: E402

from loss_mask_collator import (  # noqa: E402
    IGNORE_INDEX,
    ObservationLossMaskCollator,
    audit_sample_mask,
    encode_sample_with_mask,
)

REPO_ROOT = SCRIPT_DIR.parents[1]
ML_RUN_DIR = Path("/home/hanwen/ml-lab/runs/track3-coding-agent")
DATASETS_DIR = ML_RUN_DIR / "datasets"
EVIDENCE_DIR = REPO_ROOT / "docs" / "plan" / "evidence" / "post-training-rft-20261201"
DEFAULT_BASE_MODEL = "Qwen/Qwen2.5-Coder-7B-Instruct"


def query_nvidia_used_mb() -> int:
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
        text=True,
    )
    return int(out.strip().splitlines()[0].strip())


class VramMonitor:
    def __init__(self, interval_s: float = 1.0) -> None:
        self.interval_s = interval_s
        self.samples_mb: list[int] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self.samples_mb.append(query_nvidia_used_mb())
            except Exception:
                pass
            self._stop.wait(self.interval_s)

    def __enter__(self) -> "VramMonitor":
        self.samples_mb.append(query_nvidia_used_mb())
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._stop.set()
        self._thread.join(timeout=3.0)
        try:
            self.samples_mb.append(query_nvidia_used_mb())
        except Exception:
            pass

    @property
    def peak_mb(self) -> int:
        return max(self.samples_mb) if self.samples_mb else 0


def resolve_local_snapshot(model_id: str) -> str:
    hub_dir = Path(os.environ.get("HUGGINGFACE_HUB_CACHE", "/home/hanwen/ml-lab/hf-cache/hub"))
    repo_dir = hub_dir / ("models--" + model_id.replace("/", "--"))
    refs_main = repo_dir / "refs" / "main"
    snapshots_dir = repo_dir / "snapshots"
    if refs_main.exists():
        sha = refs_main.read_text(encoding="utf-8").strip()
        cand = snapshots_dir / sha
        if cand.exists():
            return str(cand)
    if snapshots_dir.exists():
        snaps = [p for p in snapshots_dir.iterdir() if p.is_dir()]
        if snaps:
            return str(snaps[0])
    return model_id


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    rows = []
    with path.open("r", encoding="utf-8") as fp:
        for line in fp:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def prepare_encoded_dataset(
    tokenizer: Any,
    rows: list[dict[str, Any]],
    max_seq_length: int,
    mode: str,
) -> tuple[Dataset, dict[str, Any]]:
    encoded_rows: list[dict[str, Any]] = []
    audits: list[dict[str, Any]] = []
    total_toks = 0
    total_sup = 0

    for idx, row in enumerate(rows):
        enc = encode_sample_with_mask(tokenizer, row, max_length=max_seq_length, mode=mode)
        sup_count = sum(1 for x in enc["labels"] if x != IGNORE_INDEX)
        assert sup_count > 0, f"Sample {row.get('id', idx)} has zero supervised tokens after truncation!"
        encoded_rows.append(enc)
        total_toks += len(enc["input_ids"])
        total_sup += sup_count
        if idx < 4:
            a = audit_sample_mask(tokenizer, row, max_length=max_seq_length, mode=mode)
            audits.append(
                {
                    "id": row.get("id"),
                    "total_tokens": a["total_tokens"],
                    "supervised_assistant_tokens": a["supervised_assistant_tokens"],
                    "masked_observation_tokens": a["masked_observation_tokens"],
                    "masked_ratio": a["masked_ratio"],
                }
            )

    mean_masked_ratio = round(1.0 - (total_sup / max(total_toks, 1)), 4)
    if mode == "assistant_only":
        assert mean_masked_ratio >= 0.55, (
            f"Expected >= 55% observation masking in assistant_only mode, got {mean_masked_ratio}"
        )
    summary = {
        "mode": mode,
        "num_samples": len(encoded_rows),
        "total_tokens": total_toks,
        "supervised_tokens": total_sup,
        "masked_tokens": total_toks - total_sup,
        "mean_masked_ratio": mean_masked_ratio,
        "max_sample_tokens": max((len(x["input_ids"]) for x in encoded_rows), default=0),
        "sample_audits": audits,
    }
    return Dataset.from_list(encoded_rows), summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Train 4-bit QLoRA Coding Agent RFT on RTX 4080.")
    parser.add_argument("--base-model", type=str, default=DEFAULT_BASE_MODEL)
    parser.add_argument("--mode", choices=["assistant_only", "full_loss"], default="assistant_only")
    parser.add_argument("--datasets-dir", type=Path, default=DATASETS_DIR)
    parser.add_argument("--out-root", type=Path, default=ML_RUN_DIR)
    parser.add_argument("--max-seq-length", type=int, default=8192)
    parser.add_argument("--epochs", type=int, default=2)
    parser.add_argument("--max-steps", type=int, default=-1)
    parser.add_argument("--lr", type=float, default=1.5e-4)
    parser.add_argument("--grad-accum", type=int, default=8)
    parser.add_argument("--lora-r", type=int, default=16)
    parser.add_argument("--lora-alpha", type=int, default=32)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--merge-merged", action="store_true")
    args = parser.parse_args()

    assert torch.cuda.is_available(), "CUDA GPU is required for QLoRA training"
    args.out_root.mkdir(parents=True, exist_ok=True)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)

    train_path = args.datasets_dir / "rft_train.jsonl"
    val_path = args.datasets_dir / "rft_val.jsonl"
    assert train_path.exists() and val_path.exists(), f"Run export_rft_trajectories.py first ({train_path})"

    train_raw = load_jsonl(train_path)
    val_raw = load_jsonl(val_path)

    model_source = resolve_local_snapshot(args.base_model)
    print(f"[train-rft] mode={args.mode} base={args.base_model} resolved={model_source}", flush=True)

    lora_dirname = "coder-rft-lora" if args.mode == "assistant_only" else "coder-fullloss-lora"
    lora_dir = args.out_root / lora_dirname
    ckpt_dir = args.out_root / f"checkpoints-{args.mode}"
    tb_dir = args.out_root / "tb_logs" / args.mode
    for d in (lora_dir, ckpt_dir, tb_dir):
        d.mkdir(parents=True, exist_ok=True)

    vram_before_mb = query_nvidia_used_mb()
    torch.cuda.reset_peak_memory_stats()
    t0 = time.monotonic()

    with VramMonitor(interval_s=1.0) as vmon:
        tokenizer = AutoTokenizer.from_pretrained(model_source, local_files_only=True)
        if tokenizer.pad_token is None:
            tokenizer.pad_token = tokenizer.eos_token

        bnb_config = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
        )
        try:
            model = AutoModelForCausalLM.from_pretrained(
                model_source,
                quantization_config=bnb_config,
                dtype=torch.bfloat16,
                device_map={"": 0},
                low_cpu_mem_usage=True,
                local_files_only=True,
            )
        except TypeError:
            model = AutoModelForCausalLM.from_pretrained(
                model_source,
                quantization_config=bnb_config,
                torch_dtype=torch.bfloat16,
                device_map={"": 0},
                low_cpu_mem_usage=True,
                local_files_only=True,
            )
        print(f"[train-rft] Base 4-bit model loaded in {time.monotonic() - t0:.1f}s (vram={query_nvidia_used_mb()} MiB)", flush=True)

        model.config.use_cache = False
        model = prepare_model_for_kbit_training(
            model,
            use_gradient_checkpointing=True,
            gradient_checkpointing_kwargs={"use_reentrant": False},
        )
        model.enable_input_require_grads()

        train_ds, train_audit = prepare_encoded_dataset(tokenizer, train_raw, args.max_seq_length, args.mode)
        val_ds, val_audit = prepare_encoded_dataset(tokenizer, val_raw, args.max_seq_length, args.mode)

        audit_payload = {"train": train_audit, "val": val_audit}
        (args.out_root / f"loss_mask_audit_{args.mode}.json").write_text(
            json.dumps(audit_payload, indent=2) + "\n", encoding="utf-8"
        )
        (EVIDENCE_DIR / f"loss_mask_audit_{args.mode}.json").write_text(
            json.dumps(audit_payload, indent=2) + "\n", encoding="utf-8"
        )
        print(
            f"[train-rft] Loss mask audit ({args.mode}) in {time.monotonic() - t0:.1f}s: "
            f"mean_masked_ratio={train_audit['mean_masked_ratio']}",
            flush=True,
        )

        lora_cfg = LoraConfig(
            r=args.lora_r,
            lora_alpha=args.lora_alpha,
            target_modules=[
                "q_proj",
                "k_proj",
                "v_proj",
                "o_proj",
                "gate_proj",
                "up_proj",
                "down_proj",
            ],
            lora_dropout=0.0,
            bias="none",
            task_type="CAUSAL_LM",
        )
        model = get_peft_model(model, lora_cfg)
        print(f"[train-rft] LoRA attached in {time.monotonic() - t0:.1f}s", flush=True)

        collator = ObservationLossMaskCollator(
            tokenizer=tokenizer,
            max_length=args.max_seq_length,
            mode=args.mode,
            pad_to_multiple_of=8,
        )

        # Hard batch-0 tensor verification before optimizer steps start.
        b0 = collator([train_ds[0]])
        assert int((b0["labels"] != IGNORE_INDEX).sum().item()) > 0
        if args.mode == "assistant_only":
            b0_masked = float((b0["labels"] == IGNORE_INDEX).sum().item()) / float(b0["labels"].numel())
            assert b0_masked >= 0.50, f"Batch-0 masked ratio unexpectedly low: {b0_masked:.3f}"

        steps_per_epoch = max(1, len(train_ds) // max(args.grad_accum, 1))
        total_steps = max(1, steps_per_epoch * args.epochs)
        eval_steps = max(4, steps_per_epoch // 2)

        ta_sig = inspect.signature(TrainingArguments.__init__).parameters
        ta_kwargs: dict[str, Any] = {
            "output_dir": str(ckpt_dir),
            "per_device_train_batch_size": 1,
            "per_device_eval_batch_size": 1,
            "gradient_accumulation_steps": args.grad_accum,
            "num_train_epochs": args.epochs,
            "max_steps": args.max_steps,
            "learning_rate": args.lr,
            "lr_scheduler_type": "cosine",
            "warmup_steps": max(2, int(0.05 * total_steps)),
            "bf16": True,
            "logging_steps": 4,
            "eval_steps": eval_steps,
            "save_strategy": "no",
            "optim": "paged_adamw_8bit",
            "dataloader_num_workers": 0,
            "report_to": "tensorboard",
            "seed": args.seed,
            "remove_unused_columns": False,
        }
        if "eval_strategy" in ta_sig:
            ta_kwargs["eval_strategy"] = "steps"
        elif "evaluation_strategy" in ta_sig:
            ta_kwargs["evaluation_strategy"] = "steps"
        if "logging_dir" in ta_sig:
            ta_kwargs["logging_dir"] = str(tb_dir)

        training_args = TrainingArguments(**ta_kwargs)
        trainer_sig = inspect.signature(Trainer.__init__).parameters
        tr_kwargs: dict[str, Any] = {
            "model": model,
            "args": training_args,
            "train_dataset": train_ds,
            "eval_dataset": val_ds,
            "data_collator": collator,
        }
        if "processing_class" in trainer_sig:
            tr_kwargs["processing_class"] = tokenizer
        elif "tokenizer" in trainer_sig:
            tr_kwargs["tokenizer"] = tokenizer

        trainer = Trainer(**tr_kwargs)
        train_out = trainer.train()
        final_eval = trainer.evaluate()

        model.save_pretrained(str(lora_dir))
        tokenizer.save_pretrained(str(lora_dir))

        adapter_cfg_path = lora_dir / "adapter_config.json"
        adapter_cfg = json.loads(adapter_cfg_path.read_text(encoding="utf-8"))
        resolved_base_recorded = adapter_cfg.get("base_model_name_or_path")
        adapter_cfg["base_model_name_or_path"] = args.base_model
        adapter_cfg_path.write_text(json.dumps(adapter_cfg, indent=2) + "\n", encoding="utf-8")

        log_history = list(trainer.state.log_history)
        global_step = trainer.state.global_step

        merged_dir_str = ""
        if args.merge_merged:
            merged_dir = args.out_root / ("coder-rft-merged" if args.mode == "assistant_only" else f"coder-{args.mode}-merged")
            del trainer, model
            gc.collect()
            torch.cuda.empty_cache()
            print(f"[train-rft] Merging LoRA adapter into CPU BF16 weights -> {merged_dir}", flush=True)
            try:
                base_cpu = AutoModelForCausalLM.from_pretrained(
                    model_source, dtype=torch.bfloat16, device_map="cpu", local_files_only=True
                )
            except TypeError:
                base_cpu = AutoModelForCausalLM.from_pretrained(
                    model_source, torch_dtype=torch.bfloat16, device_map="cpu", local_files_only=True
                )
            peft_cpu = PeftModel.from_pretrained(base_cpu, str(lora_dir))
            merged_cpu = peft_cpu.merge_and_unload()
            merged_dir.mkdir(parents=True, exist_ok=True)
            merged_cpu.save_pretrained(str(merged_dir), safe_serialization=True)
            tokenizer.save_pretrained(str(merged_dir))
            merged_dir_str = str(merged_dir)
            del base_cpu, peft_cpu, merged_cpu
            gc.collect()

    elapsed_s = round(time.monotonic() - t0, 2)
    peak_alloc_gib = round(torch.cuda.max_memory_allocated() / (1024**3), 3)
    peak_reserved_gib = round(torch.cuda.max_memory_reserved() / (1024**3), 3)
    peak_sys_mb = vmon.peak_mb

    step_losses = [{"step": e["step"], "loss": round(float(e["loss"]), 5)} for e in log_history if "loss" in e and "step" in e]
    eval_losses = [{"step": e["step"], "eval_loss": round(float(e["eval_loss"]), 5)} for e in log_history if "eval_loss" in e and "step" in e]

    metrics = {
        "mode": args.mode,
        "base_model": args.base_model,
        "resolved_snapshot": model_source,
        "resolved_adapter_base": resolved_base_recorded,
        "device_name": torch.cuda.get_device_name(0),
        "train_samples": len(train_ds),
        "val_samples": len(val_ds),
        "epochs": args.epochs,
        "global_step": global_step,
        "train_loss": round(float(train_out.training_loss), 5),
        "final_eval_loss": round(float(final_eval.get("eval_loss", 0.0)), 5),
        "mean_masked_ratio": train_audit["mean_masked_ratio"],
        "step_losses": step_losses,
        "eval_losses": eval_losses,
        "peak_allocated_gib": peak_alloc_gib,
        "peak_reserved_gib": peak_reserved_gib,
        "vram_before_mb": vram_before_mb,
        "vram_peak_total_mb": peak_sys_mb,
        "elapsed_seconds": elapsed_s,
        "lora_adapter_dir": str(lora_dir),
        "merged_model_dir": merged_dir_str,
    }

    out_json = args.out_root / f"train_{args.mode}_metrics.json"
    out_json.write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")
    shutil.copy2(out_json, EVIDENCE_DIR / f"train_{args.mode}_metrics.json")
    print(json.dumps(metrics, indent=2), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
