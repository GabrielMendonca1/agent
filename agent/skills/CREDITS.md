# Skill sources

Agent ships eight skills. `computer-use`, `plan` and `megamind` are listed by name, path and short description. The other five are manual. Personal and company skills are separate.

| Skill | Source and changes |
| --- | --- |
| `computer-use` | Agent's browser and macOS conventions. |
| `plan` | [Thariq Shihipar, html-plan 1.0.0](https://github.com/anthropics/claude-plugins-community/tree/f60f0454df3045f724c43c6346ec80bdcc3472b2/html-plan), [plugin MIT declaration](https://github.com/anthropics/claude-plugins-community/blob/f60f0454df3045f724c43c6346ec80bdcc3472b2/html-plan/.claude-plugin/plugin.json). Adapted for Pi; incorporates Agent's `grill` interview into the page and optional revision tags for shared goals. |
| `megamind` | Agent's mm integration and `goal` charter, checkpoints and audit. |
| `repeat` | Agent's explanation reset, informed by Paul Graham's [Write Simply](https://paulgraham.com/simply.html). Essay not redistributed. |
| `teach` | [Jane Street](https://github.com/janestreet/agent_skills/tree/45a7e47ad18b692e0df94df5619bc38b482f3d51), MIT. Manual invocation and shorter description. |
| `humanizer` | [Siqi Chen, Humanizer 5.0.0](https://github.com/blader/humanizer/tree/a7d8ee075f06e624024beac0d4485b179a5e16ab), MIT. One copy, examples split out for optional reading. |
| `impeccable` | [Paul Bakaus, Impeccable 4.13.16](https://github.com/pbakaus/impeccable/tree/a5e851836e762f73cd00282c20e4311ac059303f/.pi/skills/impeccable), Apache-2.0. Agent entry point and selected design references, edited to run without upstream CLI, hooks, services or telemetry. |
| `creative-ui` | [Julio, awwwards and jury](https://github.com/juliobsz/skills/tree/9532295aa6e02a84225c5f41dcbe81386e8e1ca6), MIT. Build guide based on `2a920ea`, merged with the newer independent review, rubric and shared evidence scripts. Local axe-core only, no anatomy install or jury-score adjustment. |

Third-party license texts travel with the respective skill directories.
