---
name: impeccable
description: "Design, critique and refine product interfaces."
disable-model-invocation: true
license: Apache-2.0
---

# Impeccable

Agent adaptation of [Impeccable](https://github.com/pbakaus/impeccable). One skill, no launcher, account, telemetry or background hooks. Use existing tools. The words below are requests, not shell commands.

Start with the actual surface, audience and intended action. Read the project's design guidance, tokens and nearby components if present. Respect its visual language unless asked for a new direction. If invoked without a target or task, offer two or three relevant options; don't start changing files.

- **Operate** (apps, tools): speed, scanning, keyboard access, recovery. Test the repeated action with real data.
- **Read** (documents): hierarchy, navigation and sustained readability. Test a long passage and a reader returning mid-page.
- **Persuade** (launch, pricing): connect one promise to evidence and a next action. Use real material, never invented results.
- **Experience** (work, galleries): let the work lead; keep navigation quiet and usable. For a full showcase build or blind jury score, use [creative-ui](../creative-ui/SKILL.md).

## Choose the change

Read only the reference that helps this request. A review reports findings without editing. For a build, test the actual interaction, not just the first frame.

| Intent | Focus |
|---|---|
| shape / build | Identify the primary path, its hardest state and one visual idea specific to this product. Compare distinct options when direction is open. |
| critique / audit | [Usability rubric](references/critique.md). Rank reproducible issues by user impact. Separate measurements, inference and taste. |
| layout / typeset / colorize | [Spatial hierarchy](references/layout.md), [type](references/typeset.md), [palette](references/colorize.md). Fix shared tokens before isolated overrides. |
| bolder / quieter / distill | [Emphasis](references/bolder.md), [restraint](references/quieter.md), [simplification](references/distill.md). Keep essential states and controls discoverable. |
| clarify / onboard | [Interface language](references/clarify.md). Name actions and show what happens next. |
| animate / delight | [Motion](references/animate.md). Show cause and effect, with a usable reduced-motion path. |
| adapt / harden | [Responsive layouts](references/adapt.md) and [edge cases](references/harden.md). Try long content, localization and interrupted work. |
| optimize | [Performance](references/optimize.md). Compare the same journey before and after. |
| polish | Fix the most visible inconsistencies across the full path. Preserve the concept. |

## Evidence

Inspect representative desktop and narrow views with real copy, focus and keyboard navigation, loading, empty, success and failure states. Check contrast (WCAG AA: 4.5:1 normal text, 3:1 large), zoom, overflow, hit targets and motion preferences. On native platforms use their accessibility and layout conventions. Report what you actually saw and what you could not test. Don't install dependencies or change project-wide settings without approval.
