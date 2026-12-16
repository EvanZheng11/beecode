import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const locales = [
  "ar",
  "de",
  "en",
  "es",
  "fr",
  "ja",
  "ko",
  "pt",
  "zh-CN",
  "zh-TW",
]
const translations = Object.fromEntries(
  locales.map((locale) => {
    const data = JSON.parse(
      readFileSync(
        resolve(process.cwd(), `src/i18n/messages/${locale}.json`),
        "utf8"
      )
    )
    return [locale, data]
  })
)

function leafKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix]
  return Object.entries(value).flatMap(([key, child]) =>
    leafKeys(child, prefix ? `${prefix}.${key}` : key)
  )
}

describe("Agent Team translations", () => {
  it.each(["TeamPlan", "TeamViewer", "TeamRequest", "TeamSettings"])(
    "%s covers all ten locales with the same keys",
    (key) => {
      const expected = leafKeys(translations.en[key]).sort()
      expect(expected.length).toBeGreaterThan(1)
      for (const locale of locales) {
        expect(leafKeys(translations[locale][key]).sort(), locale).toEqual(
          expected
        )
      }
    }
  )
})
