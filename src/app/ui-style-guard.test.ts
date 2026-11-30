import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import ts from "typescript"

const root = resolve(process.cwd(), "src")

// 这些颜色不是界面主题：保留外部品牌、任意拾色器和 Git 图的多分支身份色。
// 白名单按“路径+准确颜色”登记；新增颜色不能靠扩大整文件豁免绕过守卫。
const exceptions: Record<string, Set<string>> = {
  "components/vscode-icon.tsx": new Set(["#2196f3"]),
  // 预水合前的深色兜底必须独立于尚未应用的主题属性；保留历史防闪色值。
  "app/layout.tsx": new Set(["#09090b"]),
  // Windows 原生关闭按钮的系统交互色，不是应用主题装饰色。
  "components/layout/window-controls.tsx": new Set(["#e81123", "#c50f1f"]),
  // 第三方 Mermaid 在变量解析失败时必须保留已验证的固定调色板。
  "components/ai-elements/mermaid-theme.ts": new Set([
    "#dbeafe",
    "#60a5fa",
    "#1e293b",
    "#94a3b8",
    "#334155",
    "#eef2f7",
    "#f8fafc",
    "#cbd5e1",
    "#475569",
    "#e2e8f0",
    "#1e3a5f",
    "#e2e8f0",
    "#64748b",
  ]),
  "components/agent-icon.tsx": new Set([
    "#1e1e2e",
    "#ee4d5d",
    "#b381dd",
    "#207cfe",
    "#ff4d4d",
    "#050810",
    "#00e5cc",
    "#991b1b",
    "#b1a7ff",
    "#7a9dff",
    "#3941ff",
    "#d97757",
    "#000000",
    "#ffffff",
    "#1783ff",
    "#4d6bfe",
    "#151718",
    "#9046ff",
    "#32f08c",
    "#f23f5d",
  ]),
  "components/conversations/conversation-tag-form-dialog.tsx": new Set([
    "#000000",
    "#cf222e",
    "#9a6700",
    "#1a7f37",
    "#0f766e",
    "#0969da",
    "#8250df",
    "#bf3989",
  ]),
  "components/settings/custom-style-section.tsx": new Set(["#000000"]),
  // 助手头像色用于识别不同头像，并参与 SVG 导出与对比度计算，不是界面状态色。
  "components/personal-agent/bot-shapes.ts": new Set([
    "#171717",
    "#e5e5e5",
    "#92400e",
    "#d97706",
    "#ef4444",
    "#f87171",
    "#f97316",
    "#fb923c",
    "#facc15",
    "#fde047",
    "#22c55e",
    "#4ade80",
    "#14b8a6",
    "#2dd4bf",
    "#3b82f6",
    "#60a5fa",
    "#8b5cf6",
    "#a78bfa",
    "#d946ef",
    "#e879f9",
    "#94a3b8",
    "#64748b",
    "#3a3f47",
    "#f6f7f9",
    "#ffffff",
    "#000000",
  ]),
  "components/layout/git-log-graph-cell.tsx": new Set([
    "#3b82f6",
    "#ef4444",
    "#10b981",
    "#f59e0b",
    "#8b5cf6",
    "#ec4899",
    "#14b8a6",
    "#f97316",
  ]),
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = join(directory, entry.name)
    if (entry.name === "node_modules" || entry.name === ".DS_Store") return []
    if (entry.isDirectory()) return sourceFiles(file)
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)
      ? [file]
      : []
  })
}

function violations(text: string, name: string): string[] {
  const failures: string[] = []
  const source = ts.createSourceFile(
    name,
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )
  const check = (node: ts.Node) => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const value = node.text
      const fixedFont = /text-\[\d+(?:\.\d+)?px\]/.test(value)
      const hasHash = value.includes("#")
      if (!fixedFont && !hasHash) return
      const line =
        source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      if (fixedFont) failures.push(`${name}:${line} 固定像素字号`)
      if (hasHash) {
        // URL 片段和 SVG 引用不是颜色；className、style 中的相同值仍须拦截。
        let parent: ts.Node | undefined = value.startsWith("#")
          ? node.parent
          : undefined
        while (parent && !ts.isJsxAttribute(parent) && !ts.isSourceFile(parent))
          parent = parent.parent
        const fragment =
          parent &&
          ts.isJsxAttribute(parent) &&
          /^(?:href|xlinkHref|to)$/.test(parent.name.getText(source))
        if (fragment) return
        for (const match of value.matchAll(
          /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\da-f])/gi
        )) {
          const color = match[0].toLowerCase()
          const before = value.slice(0, match.index)
          const after = value.slice(match.index! + color.length)
          const looksLikeColor =
            /^#[\da-f]+$/i.test(value) ||
            /(?:\[|\(|,|:|\s)$/.test(before) ||
            /^[\])\s,;]/.test(after)
          if (looksLikeColor && !exceptions[name]?.has(color))
            failures.push(`${name}:${line} 未登记颜色 ${color}`)
        }
      }
    }
    ts.forEachChild(node, check)
  }
  check(source)
  return [...new Set(failures)]
}

it("界面源码禁止新增硬编码颜色和固定像素字号", () => {
  const files = [
    ...sourceFiles(join(root, "components")),
    ...sourceFiles(join(root, "app")),
  ]
  expect(
    files.flatMap((file) =>
      violations(
        readFileSync(file, "utf8"),
        relative(root, file).split("\\").join("/")
      )
    )
  ).toEqual([])
}, 15_000)

it.each([
  'const classes = "text-[17px] bg-[#123456]"',
  "const classes = `text-[17px] ${value} bg-[#123456]`",
  "const classes = `${value} text-[17px] bg-[#123456] ${tail}`",
])("普通字符串与插值模板都不能绕过守卫：%s", (source) => {
  expect(violations(source, "fixture.tsx")).toEqual([
    expect.stringContaining("固定像素字号"),
    expect.stringContaining("未登记颜色 #123456"),
  ])
})

it("忽略链接片段，但不忽略样式属性里的相同十六进制值", () => {
  expect(violations('<a href="#abc">anchor</a>', "fixture.tsx")).toEqual([])
  expect(
    violations('<svg><use href="#abcdef" /></svg>', "fixture.tsx")
  ).toEqual([])
  expect(
    violations('<div style={{ color: "#abc" }} />', "fixture.tsx")
  ).toEqual([expect.stringContaining("未登记颜色 #abc")])
})
