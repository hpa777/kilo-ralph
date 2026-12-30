import { describe, expect, it } from "vitest"
import {
  buildFinalizePrompt,
  buildFixPrompt,
  buildReviewPrompt,
  DEFAULT_FINALIZE_PROMPT,
  DEFAULT_FIX_PROMPT,
  DEFAULT_PR_PROMPT,
  DEFAULT_REVIEW_PROMPT,
  renderPrompt,
} from "../../src/core/prompt"

describe("renderPrompt", () => {
  it("substitutes milestone, branch, issue and title", () => {
    const text = renderPrompt(
      "M={milestone} B={branch} I={issue} T={title}",
      { milestone: "MVP", branch: "feat/mvp" },
      { number: 42, title: "Add webhooks" },
    )
    expect(text).toBe("M=MVP B=feat/mvp I=42 T=Add webhooks")
  })

  it("replaces every occurrence", () => {
    expect(renderPrompt("{issue}-{issue}-{milestone}-{milestone}", { milestone: "M" }, { number: 3 })).toBe(
      "3-3-M-M",
    )
  })

  it("substitutes baseBranch with main as the default", () => {
    expect(renderPrompt("B={baseBranch}", { milestone: "M" })).toBe("B=main")
    expect(
      renderPrompt("B={baseBranch}", { milestone: "M" }, undefined, { baseBranch: "develop" }),
    ).toBe("B=develop")
  })

  it("uses empty strings for missing values", () => {
    expect(renderPrompt("M={milestone} B={branch} I={issue} T={title}", { milestone: "" })).toBe(
      "M= B= I= T=",
    )
    expect(renderPrompt("{title}", { milestone: "M" }, { number: 1 })).toBe("")
  })
})

describe("prompt builders", () => {
  const phase = { milestone: "MVP", branch: "feat/mvp" }
  const pr = { number: 7, url: "https://github.com/org/repo/pull/7" }

  it("builds review prompt with custom template and defaults", () => {
    expect(
      buildReviewPrompt(
        { reviewPrompt: "R {pr} {url} {branch} {milestone}" },
        pr,
        phase,
      ),
    ).toBe("R 7 https://github.com/org/repo/pull/7 feat/mvp MVP")
    const built = buildReviewPrompt({}, pr, phase)
    expect(built).toContain("PR #7")
    expect(built).toContain("(https://github.com/org/repo/pull/7)")
    expect(built).toContain("из ветки feat/mvp в main")
    expect(built).not.toContain("{pr}")
    expect(built).not.toContain("{url}")
  })

  it("builds fix prompt with iteration and maxIterations", () => {
    expect(
      buildFixPrompt(
        { fixPrompt: "F {pr} {url} {iteration}/{maxIterations} {branch}", fixMaxIterations: 5 },
        pr,
        phase,
        2,
      ),
    ).toBe("F 7 https://github.com/org/repo/pull/7 2/5 feat/mvp")
    expect(buildFixPrompt({}, pr, phase, 1)).toContain("это попытка 1 из 3")
  })

  it("uses baseBranch in review and fix prompts", () => {
    expect(
      buildReviewPrompt({ baseBranch: "develop" }, pr, phase),
    ).toContain("из ветки feat/mvp в develop")
    expect(buildFixPrompt({ baseBranch: "develop" }, pr, phase, 1)).toContain(
      "из ветки feat/mvp в develop",
    )
  })

  it("builds finalize prompt", () => {
    expect(
      buildFinalizePrompt({ finalizePrompt: "Z {pr} {url} {branch}" }, pr, phase),
    ).toBe("Z 7 https://github.com/org/repo/pull/7 feat/mvp")
    expect(buildFinalizePrompt({}, pr, phase)).toBe(DEFAULT_FINALIZE_PROMPT.replace("{pr}", "7"))
  })
})

describe("default prompts", () => {
  it("keep the expected placeholders and verdict markers", () => {
    expect(DEFAULT_PR_PROMPT).toContain("{branch}")
    expect(DEFAULT_PR_PROMPT).toContain("{milestone}")
    expect(DEFAULT_REVIEW_PROMPT).toContain("RALPH_REVIEW_VERDICT: APPROVE")
    expect(DEFAULT_REVIEW_PROMPT).toContain("RALPH_REVIEW_VERDICT: CHANGES_REQUESTED")
    expect(DEFAULT_FIX_PROMPT).toContain("{iteration}")
    expect(DEFAULT_FIX_PROMPT).toContain("{maxIterations}")
    expect(DEFAULT_FINALIZE_PROMPT).toBe(
      [
        "В PR #{pr} прочитай последний code review и исправь мелкие замечания.",
        "Затем закоммить и запушь изменения в ветку этого PR.",
        "После успешного завершения проверок смержи PR.",
        "В конце переключи локальную ветку на main и подтяни последние изменения из удалённого репозитория.",
      ].join("\n"),
    )
  })
})
