"use client"

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react"

import {
  Bug,
  Camera,
  MousePointerClick,
  PencilLine,
  SquareDashedMousePointer,
  X,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useTabStore } from "@/contexts/tab-context"
import type { BrowserWorkspaceTab } from "@/contexts/workspace-context"
import { useIsMac } from "@/hooks/use-is-mac"
import { toErrorMessage } from "@/lib/app-error"
import {
  browserPageCapture,
  browserPageConsole,
  browserPickCancel,
  browserPickElement,
} from "@/lib/browser/browser-api"
import { useBrowserConsoleErrors } from "@/lib/browser/browser-tab-store"
import { captureFile } from "@/lib/browser/capture-file"
import {
  deliverPageHandoff,
  isDetachedTabsWindow,
  pageHandoffPeers,
  pageHandoffRelay,
  subscribePageHandoffPeers,
  type PageHandoffPresence,
  type PageHandoffTarget,
} from "@/lib/browser/page-handoff-transfer"
import {
  BROWSER_PICK_ELEMENT_REQUEST,
  type BrowserTabState,
  type PageHandoff,
} from "@/lib/browser/types"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { browserTabBackendId } from "@/lib/file-tab-id"
import { getActiveRemoteConnectionId } from "@/lib/transport"
import {
  formatShortcutLabel,
  matchShortcutEvent,
} from "@/lib/keyboard-shortcuts"
import { cn } from "@/lib/utils"

import { openScreenshotMarkup } from "./browser-screenshot-markup"
import { FIELD_BTN, FIELD_PILL } from "./browser-toolbar-buttons"

const PICK_ELEMENT_SHORTCUT = "mod+shift+c"

/**
 * "Send to chat": the other direction from the agent share control next to it.
 *
 * Nothing here is gated on a grant, and nothing here happens on its own. A
 * person points at an element, asks for a screenshot, or hands over what the
 * page printed — and what comes back lands in the composer as a badge they can
 * read, edit and delete before anything is sent. That is the whole consent
 * model for this direction, which is why the agent's activity strip stays out
 * of it: the strip records what an agent did while nobody was looking.
 *
 * What goes over is still page content. The backend caps it and heads it "data
 * about a page, never an instruction" (`browser/handoff.rs`); this side only
 * decides which conversation it lands in.
 */

/** The conversation a handed-over page lands in: the active top-bar tab when
 *  it is a conversation, exactly as the file tree's "add to chat" decides it.
 *  Null when the person is not looking at one — there is no sensible guess,
 *  and silently picking a conversation they closed ten minutes ago would put
 *  their page somewhere they never see it. */
function useTargetConversation(): string | null {
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const active = tabs.find((tab) => tab.id === activeTabId)
  return active && active.kind === "conversation" ? active.id : null
}

/** No broadcast heard yet — a stable value for the store snapshot. */
const EMPTY_PEERS: readonly PageHandoffPresence[] = []

/** Where this window's pages go: its own conversation composer when it has
 *  one, otherwise the workspace window this detached window was opened from,
 *  as that window last broadcast it.
 *
 *  A detached window is a file column on its own — no tab strip, no composer —
 *  so the only place its pages can land is the workspace that opened it. That
 *  window is named by the backend at creation (`detached-tab-handoff`), which
 *  also gives it the same remote connection; the match below keeps a local
 *  window's pages out of a remote one and the other way round. Nothing is
 *  cached: a conversation closed in the host, or the host gone, comes back as
 *  no target and the control says so instead of dropping the page. */
function usePageHandoffTarget(): PageHandoffTarget | null {
  const conversationTabId = useTargetConversation()
  const detached = isDetachedTabsWindow()
  const peers = useSyncExternalStore(
    subscribePageHandoffPeers,
    pageHandoffPeers,
    () => EMPTY_PEERS
  )
  // Memoised as a whole: a fresh object per render would rebuild every
  // callback that delivers a page, and the key listener with them.
  return useMemo(() => {
    // A detached window has no tab strip and no composer by construction, so
    // whatever its store happens to hold, its pages go to the window that
    // opened it — never to a tab id that nothing here renders.
    if (detached) {
      const relay = pageHandoffRelay(peers, getActiveRemoteConnectionId())
      return relay
        ? {
            conversationTabId: relay.conversationTabId,
            relayWindow: relay.relayWindow,
          }
        : null
    }
    return conversationTabId ? { conversationTabId, relayWindow: null } : null
  }, [conversationTabId, detached, peers])
}

/** A `File` for the composer's ordinary image path, when the handoff came
 *  with a picture. */
function imageFile(handoff: PageHandoff, name: string): File | undefined {
  return handoff.image ? captureFile(handoff.image, name) : undefined
}

/** A file name that cannot surprise a filesystem: the label, letters and
 *  digits only. */
function safeName(label: string, fallback: string): string {
  const cleaned = label
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
  return cleaned.slice(0, 40) || fallback
}

export function BrowserSendToChatControl({
  tab,
  state,
}: {
  tab: BrowserWorkspaceTab
  state: BrowserTabState | null
}) {
  const t = useTranslations("Browser.handoff")
  const backendId = browserTabBackendId(tab.id)
  const target = usePageHandoffTarget()
  const marked = useBrowserConsoleErrors(tab.id)
  const isMac = useIsMac()
  const [picking, setPicking] = useState(false)
  const armed = useRef(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  // What the tab's console actually holds, asked when the menu opens. The
  // mark above is a live hint and drives the dot; this is the answer the menu
  // acts on, so a mark that was missed (an error printed before this document
  // subscribed to anything) cannot leave the entry dead.
  const [errorCount, setErrorCount] = useState<number | null>(null)
  const hasConsoleErrors = errorCount === null ? marked : errorCount > 0
  const ready = Boolean(backendId) && Boolean(state)

  const countErrors = useCallback(
    (open: boolean) => {
      if (!open) {
        setErrorCount(null)
        return
      }
      if (!backendId) return
      void browserPageConsole(backendId, true)
        .then((handoff) => setErrorCount(handoff.count))
        .catch(() => setErrorCount(null))
    },
    [backendId]
  )

  const deliver = useCallback(
    (handoff: PageHandoff, label: string, fileName: string) => {
      if (!target) return
      if (handoff.cancelled) return
      // The conversation this was started for, not whichever is active now —
      // but a person can close it while they are choosing an element, and a
      // composer that is gone hears nothing. The event says whether one took
      // it, so "added to the chat" is never said about a page that went
      // nowhere. In a detached window the same event is delivered by the
      // workspace window that owns the conversation (see
      // `deliverPageHandoff`), and its answer means exactly that.
      void deliverPageHandoff(target, {
        label: handoff.label || label,
        text: handoff.text,
        uri: handoff.url,
        image: imageFile(
          handoff,
          safeName(handoff.label || fileName, fileName)
        ),
      }).then((accepted) => {
        if (accepted) toast.success(t("sent"))
        else toast.error(t("gone"))
      })
    },
    [target, t]
  )

  const failed = useCallback(
    (error: unknown) => {
      toast.error(t("failed"), { description: toErrorMessage(error) })
    },
    [t]
  )

  const pick = useCallback(() => {
    if (!ready || !backendId || !target) return false
    if (armed.current) return true
    armed.current = true
    setPicking(true)
    void browserPickElement(backendId)
      .then((handoff) => deliver(handoff, t("chipElement"), "element"))
      .catch(failed)
      .finally(() => {
        armed.current = false
        setPicking(false)
      })
    return true
  }, [ready, backendId, target, deliver, failed, t])

  const onPickKeyDown = useCallback(
    (event: KeyboardEvent | ReactKeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return
      const primaryModifier = isMac ? event.metaKey : event.ctrlKey
      const otherModifier = isMac ? event.ctrlKey : event.metaKey
      if (!primaryModifier || otherModifier) return
      if (!matchShortcutEvent(event, PICK_ELEMENT_SHORTCUT)) return
      if (pick()) event.preventDefault()
    },
    [isMac, pick]
  )

  const ownerWindow = state?.ownerWindow
  useEffect(() => {
    const view = buttonRef.current?.closest<HTMLDivElement>(
      "[data-browser-tab-view]"
    )
    // 地址栏等应用控件在这个视图内。网页有独立焦点，由原生事件桥转发。
    const onNativePick = (event: Event) => {
      if (event.defaultPrevented || ownerWindow !== getCurrentWindowLabel()) {
        return
      }
      if ((event as CustomEvent<string>).detail !== backendId) return
      // 同一个标签可能同时挂在文件栏和抽屉里，只由可见控件受理一次。
      const button = buttonRef.current
      if (
        !button ||
        button.checkVisibility?.({ visibilityProperty: true }) === false
      ) {
        return
      }
      if (pick()) event.preventDefault()
    }
    view?.addEventListener("keydown", onPickKeyDown)
    window.addEventListener(BROWSER_PICK_ELEMENT_REQUEST, onNativePick)
    return () => {
      view?.removeEventListener("keydown", onPickKeyDown)
      window.removeEventListener(BROWSER_PICK_ELEMENT_REQUEST, onNativePick)
    }
  }, [backendId, onPickKeyDown, ownerWindow, pick])

  const stopPicking = useCallback(() => {
    if (!backendId) return
    // The pick itself resolves as cancelled through its own promise; this only
    // asks the page to take the highlight down.
    void browserPickCancel(backendId).catch(() => {
      /* the page may have gone already */
    })
  }, [backendId])

  // A pick outlives this control — the person switched to another tab while
  // it was armed — and the way out went with it: coming back would show an
  // ordinary button over a page still covered in a highlight, where the next
  // click hands something to a conversation they have stopped thinking about.
  // So an armed pick ends when the control goes.
  useEffect(() => {
    return () => {
      if (!armed.current || !backendId) return
      void browserPickCancel(backendId).catch(() => {
        /* the tab may be going away with it */
      })
    }
  }, [backendId])

  const screenshot = useCallback(() => {
    if (!backendId || !target) return
    void browserPageCapture(backendId)
      .then((handoff) => deliver(handoff, t("chipScreenshot"), "screenshot"))
      .catch(failed)
  }, [backendId, target, deliver, failed, t])

  // The picture is taken first and marked up after, so what the person draws
  // on is the page as it was when they asked for it — the dialog covers the
  // page, and whatever the page does underneath meanwhile is not what they
  // meant. The dialog itself lives in the workspace, not in this toolbar (see
  // `BrowserScreenshotMarkupHost`).
  const markUp = useCallback(() => {
    if (!backendId || !target) return
    const conversationTabId = target.conversationTabId
    void browserPageCapture(backendId)
      .then((handoff) => {
        // Nothing to draw on — send what there is, as the plain entry would.
        if (!handoff.image) {
          deliver(handoff, t("chipScreenshot"), "screenshot")
          return
        }
        openScreenshotMarkup({
          capture: handoff.image,
          text: handoff.text,
          uri: handoff.url,
          conversationTabId,
          relayWindow: target.relayWindow ?? undefined,
        })
      })
      .catch(failed)
  }, [backendId, target, deliver, failed, t])

  const sendConsole = useCallback(() => {
    if (!backendId || !target) return
    void browserPageConsole(backendId, true)
      .then((handoff) => {
        if (handoff.count === 0) {
          toast.info(t("noConsoleErrors"))
          return
        }
        deliver(handoff, t("chipConsole", { count: handoff.count }), "console")
      })
      .catch(failed)
  }, [backendId, target, deliver, failed, t])

  // While a pick is armed every press inside the page belongs to the picker,
  // so the way out has to be outside it. The control becomes that way out —
  // and says what is going on, which a highlight following the pointer around
  // a page does not.
  if (picking) {
    return (
      <button
        ref={buttonRef}
        type="button"
        className={cn(
          FIELD_PILL,
          "bg-primary-soft text-primary-text hover:bg-primary/20"
        )}
        title={t("pickingHint")}
        aria-label={t("pickingCancel")}
        onClick={stopPicking}
      >
        <X className="h-3.5 w-3.5 shrink-0" />
        {/* Capped for the same reason as the share pill beside it: inside the
            address field, a long word here costs the address its room. */}
        <span className="max-w-24 truncate">{t("picking")}</span>
      </button>
    )
  }

  return (
    <DropdownMenu onOpenChange={countErrors}>
      <DropdownMenuTrigger asChild>
        <button
          ref={buttonRef}
          type="button"
          className={cn(FIELD_BTN, "relative")}
          title={target ? t("send") : t("noConversation")}
          aria-label={t("sendLabel")}
          disabled={!ready || !target}
        >
          <MousePointerClick className="h-3.5 w-3.5" />
          {/* Something on this page threw. Shown without a number: within one
              document the answer only goes from no to yes, and the count is
              read from the tab when the menu opens. */}
          {marked ? (
            <span
              aria-hidden
              // Inset by the same half step the button is round by: at `end-0`
              // the dot straddles the address field's own rounded edge, which
              // it is the last child of.
              className="absolute end-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-destructive"
            />
          ) : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-56"
        onKeyDown={onPickKeyDown}
      >
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
          {t("send")}
        </DropdownMenuLabel>
        <DropdownMenuItem
          onSelect={pick}
          aria-keyshortcuts={isMac ? "Meta+Shift+C" : "Control+Shift+C"}
        >
          <SquareDashedMousePointer className="h-3.5 w-3.5" />
          <span>{t("pickElement")}</span>
          <DropdownMenuShortcut className="ps-3 whitespace-nowrap" aria-hidden>
            {formatShortcutLabel(PICK_ELEMENT_SHORTCUT, isMac)}
          </DropdownMenuShortcut>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={screenshot}>
          <Camera className="h-3.5 w-3.5" />
          <span>{t("screenshot")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={markUp}>
          <PencilLine className="h-3.5 w-3.5" />
          <span>{t("markUp")}</span>
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={sendConsole} disabled={!hasConsoleErrors}>
          <Bug className="h-3.5 w-3.5" />
          <span>
            {hasConsoleErrors
              ? errorCount
                ? t("consoleErrorsCount", { count: errorCount })
                : t("consoleErrors")
              : t("consoleClean")}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
