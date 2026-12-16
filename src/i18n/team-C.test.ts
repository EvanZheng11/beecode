import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const translations = JSON.parse(
  readFileSync(resolve(process.cwd(), "src/i18n/team-C.json"), "utf8")
) as Record<string, unknown>

function leafKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix]
  return Object.entries(value).flatMap(([key, child]) =>
    leafKeys(child, prefix ? `${prefix}.${key}` : key)
  )
}

describe("TeamC translations", () => {
  it("covers all ten locales with the same keys", () => {
    expect(Object.keys(translations).sort()).toEqual(
      ["ar", "de", "en", "es", "fr", "ja", "ko", "pt", "zh-CN", "zh-TW"].sort()
    )
    const expected = leafKeys(translations.en).sort()
    expect(expected.length).toBeGreaterThan(40)
    for (const [locale, messages] of Object.entries(translations)) {
      expect(leafKeys(messages).sort(), locale).toEqual(expected)
    }
  })
})
