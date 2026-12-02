#!/home/hanwen/ml-lab/.venv-train/bin/python
"""Exact multi-turn Observation Loss Masking collator for Qwen2.5-Coder / Qwen3 ChatML.

During multi-turn Coding Agent RFT, 75%-85% of sequence tokens come from system
instructions, tool schemas, repo_read file contents, repo_grep listings, and shell_run
test logs. Computing cross-entropy on those observation tokens wastes gradient capacity
and induces environment-output hallucinations (forging <tool_response> or pytest stdout).

This module masks all system/user/tool observation tokens (plus the ChatML
`<|im_start|>assistant\\n` header) to `labels = -100`, supervising ONLY the assistant's
reasoning, `<tool_call>` payloads, final response text, and turn-terminating `<|im_end|>`.
"""

from __future__ import annotations

import copy
from dataclasses import dataclass
import json
from typing import Any, Sequence


IGNORE_INDEX = -100
_IM_START = "<|im_start|>"
_IM_END = "<|im_end|>"
_IM_START_SAFE = "__IM_START__"
_IM_END_SAFE = "__IM_END__"

assert len(_IM_START) == len(_IM_START_SAFE)
assert len(_IM_END) == len(_IM_END_SAFE)


def _sanitize_same_len(text: str) -> str:
    return text.replace(_IM_START, _IM_START_SAFE).replace(_IM_END, _IM_END_SAFE)


def _sanitize_obj(obj: Any) -> Any:
    if isinstance(obj, str):
        return _sanitize_same_len(obj)
    if isinstance(obj, list):
        return [_sanitize_obj(x) for x in obj]
    if isinstance(obj, dict):
        return {k: _sanitize_obj(v) for k, v in obj.items()}
    return obj


def _render_chat(
    tokenizer: Any,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
) -> str:
    kwargs: dict[str, Any] = {
        "tokenize": False,
        "add_generation_prompt": False,
        "enable_thinking": False,
    }
    if tools:
        kwargs["tools"] = tools
    try:
        return tokenizer.apply_chat_template(messages, **kwargs)
    except TypeError:
        kwargs.pop("enable_thinking", None)
        try:
            return tokenizer.apply_chat_template(messages, **kwargs)
        except TypeError:
            kwargs.pop("tools", None)
            return tokenizer.apply_chat_template(messages, **kwargs)


def _normalize_tool_calls(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Decode JSON-string function.arguments into dicts so Qwen ChatML |tojson emits objects."""
    normalized = copy.deepcopy(messages)
    for msg in normalized:
        for tc in msg.get("tool_calls") or []:
            fn = tc.get("function") if isinstance(tc, dict) else None
            if not isinstance(fn, dict):
                continue
            args = fn.get("arguments")
            if isinstance(args, str):
                try:
                    parsed = json.loads(args)
                    if isinstance(parsed, dict):
                        fn["arguments"] = parsed
                except json.JSONDecodeError:
                    pass
    return normalized


def compute_assistant_char_spans(
    tokenizer: Any,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None = None,
) -> tuple[str, list[tuple[int, int]]]:
    """Render full ChatML text and extract exact character spans for assistant generation bodies.

    Uses a length-preserving shadow render where literal `<|im_start|>`/`<|im_end|>` inside
    message/tool contents are neutralized before scanning structural turn delimiters, so
    adversarial source files read via `repo_read` cannot break turn boundary parsing.
    """
    norm_messages = _normalize_tool_calls(messages)
    full_text = _render_chat(tokenizer, norm_messages, tools=tools)
    shadow_msgs = []
    for m in norm_messages:
        mc = copy.deepcopy(m)
        if "content" in mc and mc["content"] is not None:
            mc["content"] = _sanitize_obj(mc["content"])
        if "reasoning_content" in mc and mc["reasoning_content"] is not None:
            mc["reasoning_content"] = _sanitize_obj(mc["reasoning_content"])
        if "tool_calls" in mc and mc["tool_calls"] is not None:
            mc["tool_calls"] = _sanitize_obj(mc["tool_calls"])
        shadow_msgs.append(mc)
    shadow_tools = _sanitize_obj(tools) if tools else None
    shadow_text = _render_chat(tokenizer, shadow_msgs, tools=shadow_tools)

    if len(shadow_text) != len(full_text):
        raise ValueError(
            f"Shadow render length mismatch ({len(shadow_text)} != {len(full_text)}); "
            "cannot safely compute character boundaries."
        )

    spans: list[tuple[int, int]] = []
    cursor = 0
    for idx, msg in enumerate(messages):
        role = msg.get("role", "")
        expected_chatml_role = "user" if role == "tool" else role
        start = shadow_text.find(_IM_START, cursor)
        if start < 0:
            raise ValueError(f"Missing {_IM_START} for turn {idx} (role={role})")

        header = f"{_IM_START}{expected_chatml_role}\n"
        if not shadow_text.startswith(header, start):
            # Fallback to finding newline after <|im_start|>role if template differs slightly.
            nl = shadow_text.find("\n", start)
            if nl < 0:
                raise ValueError(f"Malformed ChatML header at turn {idx}")
            body_start = nl + 1
        else:
            body_start = start + len(header)

        end_marker = shadow_text.find(_IM_END, body_start)
        if end_marker < 0:
            raise ValueError(f"Missing {_IM_END} for turn {idx} (role={role})")
        turn_end = end_marker + len(_IM_END)

        if role == "assistant":
            think_prefix = "<think>\n\n</think>\n\n"
            if shadow_text.startswith(think_prefix, body_start):
                body_start += len(think_prefix)
            spans.append((body_start, turn_end))

        cursor = turn_end
        if cursor < len(shadow_text) and shadow_text[cursor] == "\n":
            cursor += 1

    return full_text, spans


def encode_sample_with_mask(
    tokenizer: Any,
    sample: dict[str, Any],
    max_length: int = 8192,
    mode: str = "assistant_only",
) -> dict[str, list[int]]:
    """Tokenize one multi-turn sample and build `input_ids`, `attention_mask`, and `labels`."""
    if mode not in ("assistant_only", "full_loss"):
        raise ValueError(f"Unsupported loss mask mode: {mode}")

    messages = sample["messages"]
    tools = sample.get("tools")
    full_text, assistant_spans = compute_assistant_char_spans(tokenizer, messages, tools=tools)

    # Fast HuggingFace tokenizers support exact character-to-token offset_mapping.
    if getattr(tokenizer, "is_fast", False):
        enc = tokenizer(
            full_text,
            add_special_tokens=False,
            return_offsets_mapping=True,
            truncation=True,
            max_length=max_length,
        )
        input_ids = list(enc["input_ids"])
        attention_mask = list(enc["attention_mask"])
        offsets = list(enc["offset_mapping"])
        if mode == "full_loss":
            labels = list(input_ids)
        else:
            labels = [IGNORE_INDEX] * len(input_ids)
            for tok_idx, (tok_s, tok_e) in enumerate(offsets):
                # Special tokens added with empty offset or spanning strictly inside assistant span:
                for span_s, span_e in assistant_spans:
                    if tok_e > tok_s:
                        if tok_s >= span_s and tok_e <= span_e:
                            labels[tok_idx] = input_ids[tok_idx]
                            break
                    elif tok_s == tok_e and span_s <= tok_s <= span_e:
                        labels[tok_idx] = input_ids[tok_idx]
                        break
        return {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
            "labels": labels,
        }

    # Slow / custom test tokenizer fallback: tokenize segment-by-segment cleanly on ChatML spans.
    input_ids: list[int] = []
    labels: list[int] = []
    pos = 0
    for span_s, span_e in assistant_spans:
        if span_s > pos:
            obs_ids = list(tokenizer.encode(full_text[pos:span_s], add_special_tokens=False))
            input_ids.extend(obs_ids)
            if mode == "full_loss":
                labels.extend(obs_ids)
            else:
                labels.extend([IGNORE_INDEX] * len(obs_ids))
        asst_ids = list(tokenizer.encode(full_text[span_s:span_e], add_special_tokens=False))
        input_ids.extend(asst_ids)
        labels.extend(asst_ids)
        pos = span_e
    if pos < len(full_text):
        tail_ids = list(tokenizer.encode(full_text[pos:], add_special_tokens=False))
        input_ids.extend(tail_ids)
        if mode == "full_loss":
            labels.extend(tail_ids)
        else:
            labels.extend([IGNORE_INDEX] * len(tail_ids))

    if len(input_ids) > max_length:
        input_ids = input_ids[:max_length]
        labels = labels[:max_length]
    attention_mask = [1] * len(input_ids)
    return {
        "input_ids": input_ids,
        "attention_mask": attention_mask,
        "labels": labels,
    }


def audit_sample_mask(
    tokenizer: Any,
    sample: dict[str, Any],
    max_length: int = 8192,
    mode: str = "assistant_only",
) -> dict[str, Any]:
    """Return token counts, mask ratio, and decoded supervised spans for verification."""
    encoded = encode_sample_with_mask(tokenizer, sample, max_length=max_length, mode=mode)
    input_ids = encoded["input_ids"]
    labels = encoded["labels"]

    supervised_spans: list[str] = []
    cur_ids: list[int] = []
    for tok_id, lbl in zip(input_ids, labels):
        if lbl != IGNORE_INDEX:
            cur_ids.append(lbl)
        elif cur_ids:
            supervised_spans.append(tokenizer.decode(cur_ids, skip_special_tokens=False))
            cur_ids = []
    if cur_ids:
        supervised_spans.append(tokenizer.decode(cur_ids, skip_special_tokens=False))

    total = len(input_ids)
    sup = sum(1 for x in labels if x != IGNORE_INDEX)
    masked = total - sup
    return {
        "total_tokens": total,
        "supervised_assistant_tokens": sup,
        "masked_observation_tokens": masked,
        "masked_ratio": round(masked / max(total, 1), 4),
        "decoded_supervised_spans": supervised_spans,
        "encoded": encoded,
    }


@dataclass
class ObservationLossMaskCollator:
    """PyTorch / HuggingFace Trainer collator preserving exact observation `labels = -100`."""

    tokenizer: Any
    max_length: int = 8192
    mode: str = "assistant_only"
    pad_to_multiple_of: int = 8

    def __call__(self, features: Sequence[dict[str, Any]]) -> dict[str, Any]:
        import torch

        encoded_batch = []
        for feat in features:
            if "input_ids" in feat and "labels" in feat:
                encoded_batch.append(
                    {
                        "input_ids": list(feat["input_ids"])[: self.max_length],
                        "attention_mask": list(feat.get("attention_mask", [1] * len(feat["input_ids"])))[: self.max_length],
                        "labels": list(feat["labels"])[: self.max_length],
                    }
                )
            else:
                encoded_batch.append(
                    encode_sample_with_mask(
                        self.tokenizer,
                        feat,
                        max_length=self.max_length,
                        mode=self.mode,
                    )
                )

        max_len = max((len(x["input_ids"]) for x in encoded_batch), default=1)
        if self.pad_to_multiple_of > 1 and max_len % self.pad_to_multiple_of != 0:
            max_len = ((max_len // self.pad_to_multiple_of) + 1) * self.pad_to_multiple_of
        max_len = min(max_len, self.max_length)

        pad_id = getattr(self.tokenizer, "pad_token_id", None)
        if pad_id is None:
            pad_id = getattr(self.tokenizer, "eos_token_id", 0) or 0

        input_ids_t = []
        attn_t = []
        labels_t = []
        for item in encoded_batch:
            pad_n = max_len - len(item["input_ids"])
            input_ids_t.append(item["input_ids"] + [pad_id] * pad_n)
            attn_t.append(item["attention_mask"] + [0] * pad_n)
            labels_t.append(item["labels"] + [IGNORE_INDEX] * pad_n)

        return {
            "input_ids": torch.tensor(input_ids_t, dtype=torch.long),
            "attention_mask": torch.tensor(attn_t, dtype=torch.long),
            "labels": torch.tensor(labels_t, dtype=torch.long),
        }
