"""Optional pre_llm_call fallback for the Atlas when another memory provider is active.

Enable this bundled plugin through ``plugins.enabled`` to receive Atlas
context via ``pre_llm_call`` while a different ``memory.provider`` is selected.
The hook returns nothing when ``memory.provider`` is already ``atlas`` (the
provider's own ``prefetch`` handles injection) and for trivial prompts.
"""

from __future__ import annotations

from atlas.prefetch_fallback import pre_llm_call_fallback


def register(ctx) -> None:
    ctx.register_hook("pre_llm_call", pre_llm_call_fallback)
