## Focus MCP rules (token saving)

For any request to change one UI element, card, section or function:

1. Call `find_target` first with the component name or visible text. Do NOT grep or glob the repo.
2. Call `get_component(file, symbol)` and read ONLY that component. Never Read a whole file over 150 lines.
3. Edit only the lines you were shown. Do not refactor, rename or "clean up" anything else.
4. If the component is shared (used in more than one place), call `who_imports` first and tell me what else will change.
5. Open another file only if the `->` import path from `get_component` truly needs a change.
6. If a focus tool returns nothing useful, say so, then fall back to Grep with a narrow pattern. Never scan the whole repo.
7. When done, reply in 2-3 lines: file, lines changed, what changed.
