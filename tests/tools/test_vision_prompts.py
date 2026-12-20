"""Vision prompt modes (fast/detailed) and optional auxiliary.vision.system_prompt."""

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import tools.vision_tools as vt

VALID_PNG = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc```\x00\x00"
    b"\x00\x04\x00\x01\xf6\x178U\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _block(monkeypatch, **vision):
    monkeypatch.setattr(vt, "_auxiliary_vision_block_readonly", lambda: vision)


def test_media_messages_prepends_system_only_when_non_empty():
    plain = vt._media_messages("question", "image_url", "data:image/png;base64,AA")
    assert len(plain) == 1 and plain[0]["role"] == "user"

    with_system = vt._media_messages("question", "image_url", "data:image/png;base64,AA", system_prompt=" Be precise. ")
    assert [m["role"] for m in with_system] == ["system", "user"]
    assert with_system[0]["content"] == "Be precise."
    assert with_system[1]["content"][0] == {"type": "text", "text": "question"}

    blank = vt._media_messages("question", "image_url", "data:...", system_prompt="   ")
    assert len(blank) == 1


def test_fast_prompt_answers_question_only_without_default_system(monkeypatch):
    _block(monkeypatch, prompt_mode="fast")
    user, system = vt._vision_prompt_selection("What colour is the button?")
    assert user == (
        "Answer the following question about this image concisely and accurately. "
        "Focus only on details relevant to the question:\n\n"
        "What colour is the button?"
    )
    assert system is None


def test_detailed_prompt_is_default_and_uses_analyst_system(monkeypatch):
    _block(monkeypatch)
    user, system = vt._vision_prompt_selection("What is the total?")
    assert "structured way" in user and "visible text" in user and "UI elements" in user
    assert user.endswith("What is the total?")
    assert system == vt._DEFAULT_VISION_SYSTEM_PROMPT
    assert "visual analyst" in system


def test_custom_system_prompt_overrides_default_and_applies_to_both_modes(monkeypatch):
    _block(monkeypatch, prompt_mode="detailed", system_prompt="Custom analyst rules")
    user, system = vt._vision_prompt_selection("Q")
    assert system == "Custom analyst rules" and "structured way" in user

    _block(monkeypatch, prompt_mode="fast", system_prompt="Custom fast rules")
    user, system = vt._vision_prompt_selection("Q")
    assert system == "Custom fast rules" and user.startswith(vt._FAST_VISION_PROMPT)


def test_unknown_prompt_mode_falls_back_to_detailed(monkeypatch):
    _block(monkeypatch, prompt_mode="bogus")
    user, system = vt._vision_prompt_selection("Q")
    assert user.startswith(vt._DETAILED_VISION_PROMPT)
    assert system == vt._DEFAULT_VISION_SYSTEM_PROMPT


def test_handle_vision_analyze_passes_selected_prompt_and_system(monkeypatch):
    import asyncio
    _block(monkeypatch, prompt_mode="fast")
    mock_tool = AsyncMock(return_value=json.dumps({"success": True}))
    monkeypatch.setattr(vt, "vision_analyze_tool", mock_tool)
    monkeypatch.setattr(vt, "_should_use_native_vision_fast_path", lambda: False)
    monkeypatch.setattr(vt, "_configured_aux_model", lambda *a, **k: "vision-model")

    asyncio.run(vt._handle_vision_analyze({"image_url": "https://example.com/a.png", "question": "What is it?"}))

    args, kwargs = mock_tool.await_args
    assert args[0] == "https://example.com/a.png"
    assert args[1] == vt._FAST_VISION_PROMPT + "What is it?"
    assert args[2] == "vision-model"
    assert kwargs["system_prompt"] is None


def test_vision_analyze_tool_sends_system_message(monkeypatch, tmp_path):
    import asyncio
    img = tmp_path / "shot.png"
    img.write_bytes(VALID_PNG)
    _block(monkeypatch, prompt_mode="detailed", system_prompt="SYS RULES")
    mock_response = MagicMock()
    mock_choice = MagicMock()
    mock_choice.message.content = "A tiny red dot."
    mock_response.choices = [mock_choice]

    with (
        patch("hermes_cli.config.load_config", return_value={"auxiliary": {"vision": {}}}),
        patch("tools.vision_tools._image_to_base64_data_url", return_value="data:image/png;base64,abc"),
        patch("tools.vision_tools.async_call_llm", new_callable=AsyncMock, return_value=mock_response) as mock_llm,
    ):
        result = json.loads(asyncio.run(vt.vision_analyze_tool(str(img), "describe this", "vision-model")))

    assert result["success"] is True
    messages = mock_llm.await_args.kwargs["messages"]
    assert messages[0] == {"role": "system", "content": "SYS RULES"}
    assert messages[-1]["role"] == "user"
    assert messages[-1]["content"][0] == {"type": "text", "text": "describe this"}
    assert len(vt._media_messages("q", "image_url", "data:x", system_prompt="S")) == 2


def test_default_config_keeps_detailed_mode_and_no_system(monkeypatch, tmp_path):
    """Default auxiliary.vision (no prompt_mode/system_prompt) stays backward compatible."""
    from hermes_cli.config_defaults import DEFAULT_CONFIG

    vision_defaults = DEFAULT_CONFIG["auxiliary"]["vision"]
    assert vision_defaults["prompt_mode"] == "detailed"
    assert vision_defaults["system_prompt"] is None

    monkeypatch.setattr(vt, "_auxiliary_vision_block_readonly", lambda: {})
    user, system = vt._vision_prompt_selection("Q")
    assert user.startswith(vt._DETAILED_VISION_PROMPT)
    assert system == vt._DEFAULT_VISION_SYSTEM_PROMPT
