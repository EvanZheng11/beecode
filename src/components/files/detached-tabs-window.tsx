"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import { useTranslations } from "next-intl"

import { FileWorkspaceHeader } from "@/components/files/file-workspace-header"
import { FileWorkspacePanel } from "@/components/files/file-workspace-panel"
import { FileWorkspaceTabBar } from "@/components/files/file-workspace-tab-bar"
import { WindowControls } from "@/components/layout/window-controls"
import { AppToaster } from "@/components/ui/app-toaster"
import { useWorkspaceFileTabs } from "@/contexts/workspace-context"
import { usePlatform } from "@/hooks/use-platform"
import { closeDetachedTabsWindow } from "@/lib/detached-tab-handoff"
import { isDesktop } from "@/lib/platform"
import { disposeTauriListener } from "@/lib/tauri-listener"

/** 独立窗口只显示文件和浏览器工作区，不挂载主窗口的侧栏或状态栏。 */
export function DetachedTabsWindow() {
  const { isMac } = usePlatform()
  const t = useTranslations("Folder.workspaceContext")
  const { fileTabs, allFileTabs } = useWorkspaceFileTabs()
  const tabsRef = useRef(allFileTabs ?? fileTabs)
  const closingRef = useRef(false)

  useLayoutEffect(() => {
    tabsRef.current = allFileTabs ?? fileTabs
  }, [allFileTabs, fileTabs])

  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let unlisten: (() => void) | undefined

    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        if (disposed) return
        const current = getCurrentWindow()
        const stop = await current.onCloseRequested((event) => {
          event.preventDefault()
          if (closingRef.current) return
          const hasUnsavedFiles = tabsRef.current.some(
            (tab) => tab.kind === "file" && tab.isDirty
          )
          if (
            hasUnsavedFiles &&
            !window.confirm(t("confirmCloseAllDirtyTabs"))
          ) {
            return
          }
          closingRef.current = true
          void closeDetachedTabsWindow()
            .catch((error: unknown) => {
              console.error("[DetachedTabsWindow] 窗口关闭失败:", error)
            })
            .finally(() => {
              closingRef.current = false
            })
        })
        if (disposed) disposeTauriListener(stop, "DetachedTabsWindow")
        else unlisten = stop
      })
      .catch((error: unknown) => {
        console.error("[DetachedTabsWindow] 无法监听窗口关闭:", error)
      })

    return () => {
      disposed = true
      disposeTauriListener(unlisten, "DetachedTabsWindow")
    }
  }, [t])

  return (
    <div
      data-detached-tabs-window=""
      className="app-backdrop fixed inset-0 flex flex-col overflow-hidden text-foreground"
    >
      <div className="flex h-10 shrink-0 items-stretch bg-muted ws-transparent-bg">
        {isDesktop() && isMac && <div className="w-20 shrink-0" />}
        <div
          data-tauri-drag-region
          data-detached-fallback-strip=""
          className="flex min-w-0 flex-1 items-stretch"
        >
          <FileWorkspaceTabBar standalone />
        </div>
        <WindowControls />
      </div>
      <FileWorkspaceHeader />
      <div
        className="min-h-0 flex-1 overflow-hidden"
        data-workspace-pane="files"
      >
        <FileWorkspacePanel standalone />
      </div>
      <AppToaster position="bottom-right" duration={15000} closeButton />
    </div>
  )
}
