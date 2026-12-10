# AGENTS.md — Boilerplate (Auto-Routing, Minimalist Brain)

> Loaded automatically at chat start. Keep this file token-efficient; read skill files on demand only.

## Context First
Before starting ANY task, always read `TECH_STACK.md` and `PROGRESS.md` in the project root. They define the stack and current state.

## Brainstorming & Auto-Configure Mode (Superpowers Workflow)
If `TECH_STACK.md` still contains `TBD` placeholders OR the user asks to brainstorm/discuss a new idea:
1. **Do NOT write application code yet.**
2. Immediately load and follow `.agents/skills/brainstorming/SKILL.md` (and `.agents/skills/interview-me/SKILL.md` if deeper discovery is needed) to brainstorm with the user—ask focused, one-at-a-time questions about goals, users, features, and preferred tech stack.
3. Once aligned, **automatically update `TECH_STACK.md` and `PROGRESS.md`** with the agreed stack, architecture choices, and next steps, then ask for confirmation before moving to planning or implementation.

## Default Coding Philosophy (Ponytail YAGNI Mode)
Before writing or editing code for the first time in a session, read `.agents/skills/ponytail/SKILL.md` and strictly apply its minimalism rules: smallest, simplest complete solution using existing helpers/native/standard libs; no unrequested abstractions or extra deps; preserve security, validation, and error handling. End replies noting what was skipped and any risk.

## MCP Tools (Live Docs & Browser Verification)
- **Context7 (`context7`):** Always query Context7 before writing code with external frameworks/libraries to get up-to-date APIs and avoid deprecated patterns.
- **Playwright (`playwright`):** Use Playwright MCP to verify rendered UI, layout, and user flows when building or debugging frontend features.

## Verification Rule (Zero Unverified Claims)
Before claiming any task, bug fix, or milestone is finished, ALWAYS load `.agents/skills/verification-before-completion/SKILL.md` and run actual build/test/verification commands to prove it works.

## Lazy-Loading Skill Router (35 Skills)
Do NOT load all skills. Read ONLY the relevant `.agents/skills/<name>/SKILL.md` when a trigger matches.

| Trigger / Situation | Skill(s) |
|---|---|
| Brainstorm new idea, one-question-at-a-time discovery | brainstorming |
| Vague/underspecified ask, "interview me", "grill me" | interview-me |
| Raw idea needs shaping, stress-test assumptions | idea-refine |
| New project/feature, unclear requirements, PRD | spec-driven-development |
| Stress-test a plan for hidden failure modes, high stakes | doubt-driven-development |
| Design APIs, module boundaries, type contracts | api-and-interface-design |
| Create granular 2-5 min step-by-step implementation plan | writing-plans |
| Break high-level spec into implementable tasks | planning-and-task-breakdown |
| Implement multi-file change, next task from plan | incremental-implementation |
| Any logic/bug fix needs tests first | test-driven-development |
| Before claiming any task/fix is finished or done | verification-before-completion |
| Any code change flows through git | git-workflow-and-versioning |
| Build/modify browser UI, components, layouts | frontend-ui-engineering |
| Accessibility audit, WCAG, axe/pa11y | accessibility |
| Browser runtime debug, DOM/console/network | browser-testing-with-devtools |
| Tests fail, build breaks, unexpected errors | debugging-and-error-recovery |
| Performance regression, bottlenecks, Core Web Vitals | performance-optimization |
| Security, auth, untrusted input, OWASP, deps audit | security-and-hardening |
| Logging, metrics, tracing, alerting | observability-and-instrumentation |
| Refactor for clarity without behavior change | code-simplification |
| Code review before merge, review diff/PR | code-review-and-quality |
| CI/CD pipelines, quality gates, deploy automation | ci-cd-and-automation |
| Remove old systems/APIs, migrations, expand/contract | deprecation-and-migration |
| ADRs, decision docs, stale docs detection | documentation-and-adrs |
| Production launch, pre-launch checklist, rollback | shipping-and-launch |
| Framework best practices, source-cited code | source-driven-development |
| Define quality bar / CONSTRAINTS.md, anti-suppression | constraint-driven-development |
| Agent context setup, rules files, session start | context-engineering |
| Ponytail lazy mode, simplest solution, YAGNI | ponytail |
| Whole-repo quality audit, bloat, what to delete | ponytail-audit |
| Code review of a change (lean, plain English) | ponytail-review |
| List deferred `shortcut:` debt ledger | ponytail-debt |
| Ponytail measured savings scoreboard | ponytail-gain |
| Ponytail quick reference / help | ponytail-help |
| Skill discovery / which skill applies | using-agent-skills |

## Auto-Memory Update
After completing any significant task or milestone, ALWAYS update `PROGRESS.md` (phase, completed tasks, modified files, issues, next steps) before finishing your turn.
