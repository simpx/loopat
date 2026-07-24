import { describe, expect, test } from "bun:test"
import { mergeRepoOptions } from "./DingTalkBindingSection"

describe("mergeRepoOptions", () => {
  test("keeps unavailable selected repos visible and removable", () => {
    expect(mergeRepoOptions(["current"], ["current", "removed"])).toEqual(["current", "removed"])
  })

  test("shows selected repos even when the current roster is empty", () => {
    expect(mergeRepoOptions([], ["removed"])).toEqual(["removed"])
  })
})
