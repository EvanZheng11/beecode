"use client"

/**
 * Where a person hands one window to agents — and takes it back.
 *
 * Every normal window on the desktop, with its application, its title and a
 * small picture of it: this is the person's own screen, shown to them, so it
 * is shown in full. What an *agent* is told about an unshared window is far
 * less (no title, no picture) and is decided on the backend.
 *
 * Pictures are fetched one window at a time as the list renders, through the
 * helper — codeg itself never captures the screen. A window that can never be
 * shared (codeg's, a credential manager, one whose application cannot be
 * told) is kept out of the grid, in a folded list at the bottom with the
 * reason, and gets no picture.
 *
 * Titles and pictures both need the helper to hold Screen Recording (macOS).
 * Without it the picker says so, with the way to grant it; it reads the
 * helper's permissions as it opens and again whenever this window comes back
 * to the front, and once Screen Recording has arrived it lists the windows
 * and fetches their pictures again. Refresh fetches the pictures again too.
 *
 * Two levels are offered — the browser's pair: reading a window cannot
 * change it, acting on it can, and they are different decisions. Each window
 * has the three choices side by side, not sharing among them, so what it is
 * shared for can be seen and changed with one click; a shared window moves
 * between the levels without being taken back first. The same two, and
 * "stop sharing", are offered for every shareable window in the list at
 * once.
 *
 * The windows are grouped by application, and each application can be
 * shared as a whole: every window of it, the ones it opens later too, its
 * menus and its own shortcuts. While it is, its windows go with it — their
 * own choices are shown as the application's, and wait until it is no longer
 * shared.
 *
 * Where the person has switched it on (macOS, Windows or X11), the entire screen
 * heads the list: every window that may be shared, the ones that come up
 * later too, and the desktop's own shortcuts. While it is shared, every
 * window and application goes with it, and their own choices wait.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  AppWindow,
  ChevronDown,
  ChevronRight,
  Eye,
  Layers,
  Loader2,
  MousePointerClick,
  RotateCw,
  ScreenShare,
  ShieldOff,
  TriangleAlert,
} from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { toErrorMessage } from "@/lib/app-error"
import {
  computerAvailable,
  computerForgetApp,
  computerListShareableWindows,
  computerRememberApp,
  computerResumeAutoShare,
  computerRevokeAll,
  computerShareApp,
  computerShareScreen,
  computerShareWindow,
  computerShareWindows,
  computerStop,
  computerWindowThumbnail,
} from "@/lib/computer/computer-api"
import {
  computerStoreMark,
  setComputerSharedSince,
  setComputerStateSince,
  useComputerStore,
} from "@/lib/computer/computer-store"
import type {
  GrantLevel,
  NotGrantable,
  PickerWindow,
  RememberedApp,
} from "@/lib/computer/types"
import { useComputerEnabled } from "@/lib/computer/use-computer-enabled"
import { useComputerStatus } from "@/lib/computer/use-computer-status"
import { isLocalDesktop } from "@/lib/platform"
import { cn } from "@/lib/utils"

/** Tiles as wide as fit, none narrower than this: four across the dialog at
 *  its widest, fewer as the window narrows — wide enough for the three
 *  levels side by side in every language. */
const GRID = "grid grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] gap-3"

/** The shareable windows of one application. */
interface AppGroup {
  /** The application's process and key: one application, one group. */
  key: string
  appName: string
  windows: PickerWindow[]
}

/** A picture of one shareable window, fetched once. Keyed by the caller on
 *  the target id and on the picker's picture round, so a different window —
 *  or the same one asked for again — is a fresh component. Shown whole, as
 *  a window on a backdrop, whatever its shape. */
function Thumbnail({ targetId }: { targetId: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    computerWindowThumbnail(targetId)
      .then((url) => {
        if (!cancelled) setSrc(url)
      })
      .catch(() => {
        if (!cancelled) setSrc(null)
      })
    return () => {
      cancelled = true
    }
  }, [targetId])

  return (
    <div className="relative aspect-video w-full bg-muted/60">
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- a data: URL from the helper, not a route next/image could optimise
        <img
          src={src}
          alt=""
          className="absolute inset-0 m-auto max-h-[calc(100%-1rem)] max-w-[calc(100%-1rem)] rounded-[calc(var(--radius)*0.3)] shadow-sm ring-1 ring-foreground/10"
        />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center">
          {src === undefined ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : (
            <AppWindow className="size-6 text-muted-foreground/50" />
          )}
        </div>
      )}
    </div>
  )
}

/** One shareable window: its picture, whose it is, and what it is shared
 *  for. The tile takes the colour of its level — primary to be read, danger to
 *  be acted on — as the strip over the screen does. */
function WindowTile({
  item: w,
  level,
  viaApp,
  viaScreen,
  viaRemembered = false,
  lockHint,
  autoSharing = false,
  pending,
  disabled,
  pictures,
  onLevel,
}: {
  item: PickerWindow
  level: GrantLevel
  /** Shared with its whole application: its level is the application's. */
  viaApp: boolean
  /** Shared with the entire screen: its level is the screen's. */
  viaScreen: boolean
  /** 由长期记住的应用授权生效，逐窗控件锁定。 */
  viaRemembered?: boolean
  /** 长期授权锁定时的说明。 */
  lockHint?: string
  /** 自动共享生效中：隐藏会被下次刷新覆盖的逐窗降级控件。 */
  autoSharing?: boolean
  /** The level a change on its way for this window is going to. */
  pending: GrantLevel | null
  disabled: boolean
  /** The picker's picture round, part of the picture's key. */
  pictures: number
  onLevel: (next: GrantLevel) => void
}) {
  const t = useTranslations("ComputerUse.picker")
  const tComputer = useTranslations("ComputerUse")
  const appName = w.appName || t("unnamedApp")
  return (
    <div
      className={cn(
        "flex flex-col overflow-hidden rounded-2xl border bg-card transition-[border-color,box-shadow]",
        level === "none" && "hover:border-foreground/20",
        level === "read" && "border-primary/70 ring-2 ring-primary/25",
        level === "control" &&
          "border-tone-danger/70 ring-2 ring-tone-danger/15"
      )}
    >
      <div className="relative">
        <Thumbnail key={`${w.targetId}:${pictures}`} targetId={w.targetId} />
        {(w.minimized || w.hidden) && (
          <span className="absolute start-2 top-2 rounded-4xl bg-background/85 px-2 py-0.5 text-2xs text-muted-foreground shadow-sm backdrop-blur-sm">
            {w.minimized ? t("minimized") : t("hidden")}
          </span>
        )}
        {(viaApp || viaScreen || viaRemembered) && (
          <span className="absolute end-2 top-2 rounded-4xl bg-background/85 px-2 py-0.5 text-2xs text-muted-foreground shadow-sm backdrop-blur-sm">
            {t(
              viaScreen
                ? "viaScreen"
                : viaRemembered
                  ? "viaRemembered"
                  : "viaApp"
            )}
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-2 border-t px-2.5 pt-2 pb-2.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-xs font-medium" title={appName}>
            {appName}
          </p>
          <p
            className="truncate text-2xs text-muted-foreground"
            title={w.title}
          >
            {w.title || t("untitled")}
          </p>
        </div>
        {autoSharing ? (
          <p
            className={cn(
              "text-2xs font-medium",
              level === "control"
                ? "text-tone-danger"
                : level === "read"
                  ? "text-primary-text"
                  : "text-muted-foreground"
            )}
          >
            {level === "none"
              ? t("levelNone")
              : tComputer(`level.${level === "control" ? "control" : "read"}`)}
          </p>
        ) : (
          <div title={lockHint}>
            <LevelControl
              label={t("levelLabel", { app: appName })}
              level={level}
              pending={pending}
              disabled={disabled || viaApp || viaScreen || viaRemembered}
              onLevel={onLevel}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** The entire screen, at the head of the list: what it is shared for, and
 *  what sharing it takes in. Coloured by its level, as a window's tile. */
function ScreenCard({
  level,
  pending,
  disabled,
  onLevel,
}: {
  level: GrantLevel
  pending: GrantLevel | null
  disabled: boolean
  onLevel: (next: GrantLevel) => void
}) {
  const t = useTranslations("ComputerUse.picker")
  return (
    <section
      aria-label={t("screenTitle")}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border bg-card px-3 py-2.5 transition-[border-color,box-shadow]",
        level === "read" && "border-primary/70 ring-2 ring-primary/25",
        level === "control" &&
          "border-tone-danger/70 ring-2 ring-tone-danger/15"
      )}
    >
      <ScreenShare className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium">{t("screenTitle")}</p>
        <p className="text-2xs leading-snug text-muted-foreground">
          {t("screenHint")}
        </p>
      </div>
      <div className="w-48">
        <LevelControl
          label={t("screenLevelLabel")}
          level={level}
          pending={pending}
          disabled={disabled}
          onLevel={onLevel}
        />
      </div>
    </section>
  )
}

const LEVELS = [
  { level: "none", label: "levelNone" },
  { level: "read", label: "levelRead" },
  { level: "control", label: "levelControl" },
] as const

/** Not shared, read, act — side by side, the one in force marked, each a
 *  click away. Buttons rather than radios: arrowing across radios would
 *  share the window at every stop on the way. Words only: a third of a
 *  narrow tile has no room for an icon beside "Handeln" or "読み取り". */
function LevelControl({
  label,
  level,
  pending,
  disabled,
  onLevel,
}: {
  /** What the group is called to a screen reader. */
  label: string
  level: GrantLevel
  pending: GrantLevel | null
  disabled: boolean
  onLevel: (next: GrantLevel) => void
}) {
  const t = useTranslations("ComputerUse.picker")
  const hint: Record<GrantLevel, string | undefined> = {
    none: level === "none" ? undefined : t("stopSharing"),
    read: t("shareRead"),
    control: t("shareControl"),
  }
  return (
    <div
      role="group"
      aria-label={label}
      className="grid grid-cols-3 gap-0.5 rounded-4xl bg-muted p-0.5"
    >
      {LEVELS.map(({ level: option, label }) => {
        const on = level === option
        return (
          <button
            key={option}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            title={hint[option]}
            onClick={() => {
              if (!on) onLevel(option)
            }}
            className={cn(
              "flex h-6 min-w-0 items-center justify-center gap-1 rounded-4xl px-1.5 text-2xs font-medium text-muted-foreground transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-60",
              !on && "hover:bg-background/60 hover:text-foreground",
              on && "bg-background text-foreground shadow-sm",
              on && option === "read" && "bg-primary text-primary-foreground",
              on &&
                option === "control" &&
                "bg-destructive text-destructive-foreground"
            )}
          >
            {pending === option && (
              <Loader2 className="size-3 shrink-0 animate-spin" />
            )}
            <span className="truncate">{t(label)}</span>
          </button>
        )
      })}
    </div>
  )
}

export function ComputerWindowPicker({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslations("ComputerUse.picker")
  const tComputer = useTranslations("ComputerUse")
  const desktopHere = isLocalDesktop()
  const {
    rememberedApps,
    mark: settingsMark,
    applySince,
  } = useComputerEnabled({ desktopOnly: true, live: open && desktopHere })
  // Whether a window is shared is read from the live store, not from the list
  // as it was fetched: a grant can end (it lapses, another window stops it)
  // while the picker is open. Until the store has heard anything, the list's
  // own word is the only one there is.
  const { shared, sharedScreen, sharedKnown } = useComputerStore()
  /** What a window is shared for, and whether with its whole application or
   *  the entire screen. */
  const stateOf = (
    w: PickerWindow
  ): {
    level: GrantLevel
    wholeApp: boolean
    appId?: string
    wholeScreen: boolean
    remembered: boolean
  } => {
    if (!sharedKnown) {
      const level = w.level
      return {
        level,
        wholeApp: !!w.wholeApp,
        appId: w.appId,
        wholeScreen: !!w.wholeScreen,
        remembered: w.remembered === true && level !== "none",
      }
    }
    const s = shared.find((x) => x.targetId === w.targetId)
    const level = s?.level ?? "none"
    return {
      level,
      wholeApp: !!s?.wholeApp,
      appId: s?.appId,
      wholeScreen: !!s?.wholeScreen,
      remembered: s?.remembered === true && level !== "none",
    }
  }
  const [windows, setWindows] = useState<PickerWindow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** The window a change is on its way for, and the level it goes to. */
  const [busy, setBusy] = useState<{
    targetId: string
    level: GrantLevel
  } | null>(null)
  /** The application a change is on its way for, and the level it goes to. */
  const [busyApp, setBusyApp] = useState<{
    key: string
    level: GrantLevel
  } | null>(null)
  /** The level a change to the entire screen is on its way to. */
  const [busyScreen, setBusyScreen] = useState<GrantLevel | null>(null)
  /** A long-term app permission change is on its way. */
  const [busyRemember, setBusyRemember] = useState<{
    key: string
    action: "remember" | "forget"
  } | null>(null)
  /** 确认长期记住的应用与级别。 */
  const [confirmRemember, setConfirmRemember] = useState<{
    group: AppGroup
    level: Exclude<GrantLevel, "none">
  } | null>(null)
  /** A change to every window at once is on its way. */
  const [bulk, setBulk] = useState(false)
  /** 恢复暂停的长期授权正在进行。 */
  const [resuming, setResuming] = useState(false)
  /** One change at a time: a "stop sharing all" that lands before a share
   *  still on its way would be undone by it, and the other way round. */
  const changing =
    bulk ||
    busy !== null ||
    busyApp !== null ||
    busyScreen !== null ||
    busyRemember !== null ||
    resuming
  const [showUnshareable, setShowUnshareable] = useState(false)
  /** Bumped to fetch every picture again: each is fetched once per value. */
  const [pictures, setPictures] = useState(0)
  /** The latest load; an older one that answers late is dropped. */
  const loadSeqRef = useRef(0)
  const {
    status,
    error: permissionError,
    refresh: refreshStatus,
    request,
    requesting,
  } = useComputerStatus(open && computerAvailable())
  const autoShareAll = status?.autoShareAll === true
  const autoSharePaused = status?.autoSharePaused === true
  const rememberedByKey = new Map(
    rememberedApps.map((app): [string, RememberedApp] => [app.key, app])
  )
  const permissions = status?.permissions
  const screenRecording = permissions?.required
    ? permissions.screenRecording
    : undefined
  /** What the entire screen is shared for. While it is, every window and
   *  application goes with it. */
  const screenLevel: GrantLevel = sharedScreen?.level ?? "none"
  const screenShared = screenLevel !== "none"
  /** 自动共享处于配置生效态；整屏共享优先时不再作为当前生效模式。 */
  const autoShareConfigured = autoShareAll && !autoSharePaused
  const autoSharing = autoShareConfigured && !screenShared
  /** 长期应用授权作为手动模式的子集；自动共享或整屏优先，暂停时同样暂停。 */
  const rememberedActive =
    !autoShareAll &&
    !autoSharePaused &&
    !screenShared &&
    status?.enabled !== false &&
    rememberedApps.length > 0
  const screenOffered = !!status?.screenOffered || screenShared
  /** 当前真正生效的长期应用授权（以后端回报的 remembered 与实际级别为准，
   *  不凭已保存名单判断，应用被替换后旧记住不再生效）。 */
  const activeRememberedOf = (
    w: PickerWindow | undefined
  ): { key: string; level: GrantLevel } | undefined => {
    if (!rememberedActive || screenShared || !w) return undefined
    const state = stateOf(w)
    if (!state.remembered) return undefined
    return { key: w.appKey, level: state.level }
  }
  const levelOf = (w: PickerWindow): GrantLevel => stateOf(w).level

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setError(null)
    try {
      const listed = await computerListShareableWindows()
      if (seq === loadSeqRef.current) setWindows(listed)
    } catch (e) {
      if (seq !== loadSeqRef.current) return
      setError(toErrorMessage(e))
      setWindows([])
    }
  }, [])

  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- clears the stale list right before kicking off the fetch on open
      setWindows(null)
      setNotice(null)
      void load()
    }
  }, [open, load])

  /** The list again, and every picture in it. */
  const reload = useCallback(() => {
    setPictures((n) => n + 1)
    return load()
  }, [load])

  /** Screen Recording was missing and is here now: the titles and pictures
   *  it withheld can be had. */
  const missedRef = useRef(false)
  useEffect(() => {
    if (screenRecording === false) {
      missedRef.current = true
    } else if (screenRecording && missedRef.current) {
      missedRef.current = false
      void reload()
    }
  }, [screenRecording, reload])

  const shareable = windows?.filter((w) => !w.notGrantable) ?? []
  const unshareable =
    windows?.filter(
      (w): w is PickerWindow & { notGrantable: NotGrantable } =>
        !!w.notGrantable
    ) ?? []
  const sharedCount = shareable.filter((w) => levelOf(w) !== "none").length
  const anyShared = sharedCount > 0 || screenShared
  /** The shareable windows by application, in the list's order. */
  const groups: AppGroup[] = []
  for (const w of shareable) {
    const key = `${w.pid}:${w.appKey}`
    let group = groups.find((g) => g.key === key)
    if (!group) {
      group = { key, appName: w.appName || t("unnamedApp"), windows: [] }
      groups.push(group)
    }
    group.windows.push(w)
  }
  /** What an application is shared for as a whole: what its windows shared
   *  with it say. */
  const appOf = (group: AppGroup): { level: GrantLevel; appId?: string } => {
    const remembered = activeRememberedOf(group.windows[0])
    if (remembered) return { level: remembered.level }
    for (const w of group.windows) {
      const state = stateOf(w)
      if (state.wholeApp) return { level: state.level, appId: state.appId }
    }
    return { level: "none" }
  }

  /** Every shareable window in the list, at one level — as each window's own
   *  menu would do it, one after the other. */
  const shareAll = async (next: GrantLevel) => {
    const mark = computerStoreMark()
    setBulk(true)
    setError(null)
    setNotice(null)
    try {
      // A window shared with its whole application goes with it.
      const result = await computerShareWindows(
        shareable
          .filter((w) => !stateOf(w).wholeApp && !activeRememberedOf(w))
          .map((w) => w.targetId),
        next
      )
      setComputerSharedSince(result.shared, mark)
      if (result.skipped > 0) {
        setNotice(t("skipped", { count: result.skipped }))
        // Some have closed since the list was read.
        void load()
      }
    } catch (e) {
      setError(toErrorMessage(e))
      void load()
    } finally {
      setBulk(false)
    }
  }

  const stopAll = async () => {
    const mark = computerStoreMark()
    setBulk(true)
    setError(null)
    setNotice(null)
    try {
      if (
        autoShareAll ||
        rememberedActive ||
        (screenShared && rememberedApps.length > 0)
      ) {
        await computerStop()
        setComputerStateSince({ shared: [] }, mark)
        await refreshStatus()
      } else {
        await computerRevokeAll()
        setComputerStateSince({ shared: [] }, mark)
      }
    } catch (e) {
      setError(toErrorMessage(e))
    } finally {
      setBulk(false)
    }
  }

  const setAppLevel = async (
    group: AppGroup,
    appId: string | undefined,
    next: GrantLevel
  ) => {
    const first = group.windows[0]
    if (!appId && !first) return
    const mark = computerStoreMark()
    setBusyApp({ key: group.key, level: next })
    setError(null)
    try {
      setComputerStateSince(
        await computerShareApp(
          appId ? { appId } : { targetId: first.targetId },
          next
        ),
        mark
      )
    } catch (e) {
      setError(toErrorMessage(e))
      void load()
    } finally {
      setBusyApp(null)
    }
  }

  const setScreenLevel = async (next: GrantLevel) => {
    const mark = computerStoreMark()
    setBusyScreen(next)
    setError(null)
    try {
      setComputerStateSince(await computerShareScreen(next), mark)
      // 不共享整屏会暂停此前的自动/长期授权，刷新状态以显示暂停与恢复入口。
      if (next === "none" && (autoShareAll || rememberedApps.length > 0)) {
        await refreshStatus()
      }
    } catch (e) {
      setError(toErrorMessage(e))
    } finally {
      setBusyScreen(null)
    }
  }

  const setLevel = async (item: PickerWindow, next: GrantLevel) => {
    const mark = computerStoreMark()
    setBusy({ targetId: item.targetId, level: next })
    setError(null)
    try {
      setComputerSharedSince(
        await computerShareWindow(item.targetId, next),
        mark
      )
    } catch (e) {
      setError(toErrorMessage(e))
      // The window may have closed; the list says what is there now.
      void load()
    } finally {
      setBusy(null)
    }
  }

  const rememberApp = async () => {
    if (!confirmRemember) return
    const { group, level } = confirmRemember
    const first = group.windows[0]
    if (!first) return
    const mark = settingsMark()
    setBusyRemember({ key: group.key, action: "remember" })
    setError(null)
    setNotice(null)
    try {
      const updated = await computerRememberApp(first.targetId, level)
      applySince(updated, mark)
      await refreshStatus()
      await reload()
    } catch (e) {
      setError(`${t("rememberFailed")}: ${toErrorMessage(e)}`)
    } finally {
      setConfirmRemember(null)
      setBusyRemember(null)
    }
  }

  const forgetApp = async (group: AppGroup, app: RememberedApp) => {
    const mark = settingsMark()
    setBusyRemember({ key: group.key, action: "forget" })
    setError(null)
    setNotice(null)
    try {
      const updated = await computerForgetApp(app.key)
      applySince(updated, mark)
      await refreshStatus()
      await reload()
    } catch (e) {
      setError(`${t("forgetFailed")}: ${toErrorMessage(e)}`)
    } finally {
      setBusyRemember(null)
    }
  }

  const resumeRemembered = async () => {
    if (screenShared || status?.autoShareEpoch === undefined) return
    setResuming(true)
    setError(null)
    setNotice(null)
    try {
      await computerResumeAutoShare(status.autoShareEpoch)
      await refreshStatus()
    } catch (e) {
      setError(toErrorMessage(e))
      await refreshStatus()
    } finally {
      setResuming(false)
    }
  }

  /** 全局自动共享优先但不阻止保存长期授权；已暂停或总开关关闭时桌面端仍拒绝。 */
  const canRemember = status?.enabled !== false && !autoSharePaused
  const rememberedPausedNotice =
    autoSharePaused && !autoShareAll && rememberedApps.length > 0
  const rememberedSavedNotice =
    autoShareAll &&
    !autoSharePaused &&
    !screenShared &&
    rememberedApps.length > 0
  const rememberedActiveNotice =
    rememberedActive && rememberedApps.length > 0 && !autoSharing

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AlertDialog
        open={confirmRemember !== null}
        onOpenChange={(next) => {
          if (!next && busyRemember === null) setConfirmRemember(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("rememberConfirmTitle", {
                app: confirmRemember?.group.appName ?? t("unnamedApp"),
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                confirmRemember?.level === "control"
                  ? "rememberConfirmControl"
                  : "rememberConfirmRead",
                {
                  app: confirmRemember?.group.appName ?? t("unnamedApp"),
                }
              )}
              {autoSharing && (
                <span className="mt-2 block">
                  {t("rememberConfirmAutoShare")}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busyRemember !== null}>
              {t("rememberConfirmCancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={busyRemember !== null}
              onClick={(e) => {
                e.preventDefault()
                void rememberApp()
              }}
            >
              {t("rememberConfirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* A column: the header, toolbar and notices stay put, and only the
        windows scroll — never the dialog around them as well. */}
      <DialogContent className="flex max-h-[min(calc(100dvh-2rem),52rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-5xl">
        <div className="px-6 pt-6">
          <DialogHeader>
            <DialogTitle>
              {screenOffered ? t("screenOrWindowTitle") : t("title")}
            </DialogTitle>
            <DialogDescription>{t("description")}</DialogDescription>
          </DialogHeader>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-6 pt-5 pb-3">
          <p className="text-xs text-muted-foreground">
            {windows ? t("count", { count: shareable.length }) : t("loading")}
            {anyShared && (
              <span className="text-primary-text">
                {" · "}
                {t("sharedCount", { count: sharedCount })}
              </span>
            )}
          </p>
          <div className="flex items-center gap-1.5">
            {(anyShared || autoSharing || rememberedActive) && (
              <Button
                size="sm"
                variant="destructive"
                onClick={() => void stopAll()}
                disabled={changing}
              >
                {t("stopSharingAll")}
              </Button>
            )}
            {!autoSharing && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={
                      changing || screenShared || shareable.length === 0
                    }
                  >
                    {bulk ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Layers className="size-3.5" />
                    )}
                    {t("shareAll")}
                    <ChevronDown className="size-3 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-56">
                  <DropdownMenuItem onSelect={() => void shareAll("read")}>
                    <Eye className="size-3.5" />
                    {t("shareAllRead")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => void shareAll("control")}>
                    <MousePointerClick className="size-3.5" />
                    {t("shareAllControl")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={() => void reload()}
              disabled={windows === null}
              title={t("refresh")}
              aria-label={t("refresh")}
            >
              <RotateCw className="size-3.5" />
            </Button>
          </div>
        </div>

        {(autoSharing ||
          (autoShareAll && autoSharePaused) ||
          rememberedPausedNotice ||
          rememberedSavedNotice ||
          rememberedActiveNotice ||
          screenRecording === false ||
          error ||
          notice) && (
          <div className="space-y-2 px-6 pb-3">
            {autoSharing && (
              <div className="rounded-xl border border-primary/20 bg-primary-soft px-3 py-2 text-xs text-primary-text">
                {t("autoShareActive")}
              </div>
            )}

            {rememberedSavedNotice && (
              <div className="rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {t("rememberedSaved", { count: rememberedApps.length })}
              </div>
            )}

            {rememberedActiveNotice && (
              <div className="rounded-xl border border-primary/20 bg-primary-soft px-3 py-2 text-xs text-primary-text">
                {t("rememberedActive", { count: rememberedApps.length })}
              </div>
            )}

            {(autoShareAll && autoSharePaused) || rememberedPausedNotice ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-tone-warning/30 bg-tone-warning/10 px-3 py-2 text-xs text-tone-warning">
                <span className="min-w-0 flex-1">
                  {autoShareAll ? t("autoSharePaused") : t("rememberedPaused")}
                </span>
                {desktopHere && (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={
                      resuming ||
                      changing ||
                      screenShared ||
                      status?.autoShareEpoch === undefined
                    }
                    onClick={() => void resumeRemembered()}
                  >
                    {autoShareAll
                      ? tComputer("autoShare.resume")
                      : t("rememberResume")}
                  </Button>
                )}
              </div>
            ) : null}

            {screenRecording === false && (
              <div className="flex items-center gap-2.5 rounded-xl border border-tone-warning/30 bg-tone-warning/5 px-3 py-2">
                <TriangleAlert className="size-4 shrink-0 text-tone-warning" />
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-xs text-tone-warning">
                    {t("noScreenRecording")}
                  </p>
                  {permissionError && (
                    <p className="text-2xs break-words text-destructive">
                      {permissionError}
                    </p>
                  )}
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  className="shrink-0"
                  disabled={requesting !== null}
                  onClick={() => void request("screenRecording")}
                >
                  {tComputer("permissions.request")}
                </Button>
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs break-words text-destructive">
                {error}
              </div>
            )}

            {notice && (
              <div className="rounded-xl border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {notice}
              </div>
            )}
          </div>
        )}

        <ScrollArea className="min-h-0 flex-1 border-t">
          <div className="space-y-4 px-6 pt-4 pb-6">
            {screenOffered && (
              <ScreenCard
                level={screenLevel}
                pending={busyScreen}
                disabled={changing}
                onLevel={(next) => void setScreenLevel(next)}
              />
            )}
            {windows === null ? (
              <div className={GRID} aria-hidden="true">
                {Array.from({ length: 4 }, (_, i) => (
                  <div key={i} className="overflow-hidden rounded-2xl border">
                    <Skeleton className="aspect-video w-full rounded-none" />
                    <div className="space-y-1.5 border-t px-2.5 py-2.5">
                      <Skeleton className="h-3 w-2/3 rounded-md" />
                      <Skeleton className="h-2.5 w-1/2 rounded-md" />
                    </div>
                  </div>
                ))}
              </div>
            ) : shareable.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed px-6 py-10 text-center text-sm text-muted-foreground">
                <AppWindow className="size-6 text-muted-foreground/50" />
                {t(windows.length === 0 ? "empty" : "noneShareable")}
              </div>
            ) : (
              <div className="space-y-5">
                {groups.map((group) => {
                  const app = appOf(group)
                  const first = group.windows[0]
                  const remembered = first
                    ? rememberedByKey.get(first.appKey)
                    : undefined
                  const activeRemembered = activeRememberedOf(first)
                  const rememberedBusyHere = busyRemember?.key === group.key
                  return (
                    <section
                      key={group.key}
                      aria-label={group.appName}
                      className="space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                        <p className="min-w-0 truncate text-xs font-medium">
                          {group.appName}
                          <span className="font-normal text-muted-foreground">
                            {" · "}
                            {t("count", { count: group.windows.length })}
                          </span>
                        </p>
                        <div className="flex flex-wrap items-center gap-2">
                          {!autoSharing && (
                            <div
                              className="flex items-center gap-2"
                              title={
                                activeRemembered
                                  ? t("rememberedLock", {
                                      app: group.appName,
                                    })
                                  : t("wholeAppHint", { app: group.appName })
                              }
                            >
                              <span className="text-2xs text-muted-foreground">
                                {t("wholeApp")}
                              </span>
                              <div className="w-48">
                                <LevelControl
                                  label={t("appLevelLabel", {
                                    app: group.appName,
                                  })}
                                  level={app.level}
                                  pending={
                                    busyApp?.key === group.key
                                      ? busyApp.level
                                      : null
                                  }
                                  disabled={
                                    changing ||
                                    screenShared ||
                                    !!activeRemembered
                                  }
                                  onLevel={(next) =>
                                    void setAppLevel(group, app.appId, next)
                                  }
                                />
                              </div>
                            </div>
                          )}
                          {desktopHere &&
                            (remembered ? (
                              <div className="flex items-center gap-1.5">
                                {(autoShareAll ||
                                  autoSharePaused ||
                                  activeRemembered) && (
                                  <span
                                    className={
                                      autoSharePaused ||
                                      (autoShareAll && !activeRemembered)
                                        ? "rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground"
                                        : "rounded-full bg-primary-soft px-2 py-0.5 text-2xs font-medium text-primary-text"
                                    }
                                  >
                                    {autoSharePaused
                                      ? t("rememberedPausedBadge")
                                      : autoShareAll
                                        ? t("rememberedSavedBadge", {
                                            level: t(
                                              remembered.level === "control"
                                                ? "levelControl"
                                                : "levelRead"
                                            ),
                                          })
                                        : t("rememberedBadge", {
                                            level: t(
                                              activeRemembered?.level ===
                                                "control"
                                                ? "levelControl"
                                                : "levelRead"
                                            ),
                                          })}
                                  </span>
                                )}
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  disabled={changing}
                                  aria-label={t("forgetLongTermLabel", {
                                    app: group.appName,
                                  })}
                                  onClick={() =>
                                    void forgetApp(group, remembered)
                                  }
                                >
                                  {rememberedBusyHere &&
                                  busyRemember?.action === "forget"
                                    ? t("forgetting")
                                    : t("forgetLongTerm")}
                                </Button>
                              </div>
                            ) : (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    disabled={
                                      changing || screenShared || !canRemember
                                    }
                                  >
                                    {rememberedBusyHere &&
                                    busyRemember?.action === "remember" ? (
                                      <Loader2 className="size-3 animate-spin" />
                                    ) : (
                                      <Layers className="size-3" />
                                    )}
                                    {t("remember")}
                                    <ChevronDown className="size-3 opacity-60" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      setConfirmRemember({
                                        group,
                                        level: "read",
                                      })
                                    }
                                  >
                                    <Eye className="size-3.5" />
                                    {t("rememberRead")}
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      setConfirmRemember({
                                        group,
                                        level: "control",
                                      })
                                    }
                                  >
                                    <MousePointerClick className="size-3.5" />
                                    {t("rememberControl")}
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ))}
                        </div>
                      </div>
                      <div className={GRID}>
                        {group.windows.map((w) => {
                          const windowRemembered = activeRememberedOf(w)
                          return (
                            <WindowTile
                              key={w.targetId}
                              item={w}
                              level={levelOf(w)}
                              viaApp={!windowRemembered && stateOf(w).wholeApp}
                              viaScreen={stateOf(w).wholeScreen}
                              viaRemembered={!!windowRemembered}
                              lockHint={
                                windowRemembered
                                  ? t("rememberedLock", {
                                      app: group.appName,
                                    })
                                  : undefined
                              }
                              autoSharing={autoSharing}
                              pending={
                                busy?.targetId === w.targetId
                                  ? busy.level
                                  : null
                              }
                              disabled={
                                changing || screenShared || !!windowRemembered
                              }
                              pictures={pictures}
                              onLevel={(next) => void setLevel(w, next)}
                            />
                          )
                        })}
                      </div>
                    </section>
                  )
                })}
              </div>
            )}

            {unshareable.length > 0 && (
              <Collapsible
                open={showUnshareable}
                onOpenChange={setShowUnshareable}
              >
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    className="flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <ChevronRight
                      className={cn(
                        "size-3.5 transition-transform rtl:rotate-180",
                        showUnshareable && "rotate-90 rtl:rotate-90"
                      )}
                    />
                    {t("unshareable", { count: unshareable.length })}
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <ul className="mt-2 divide-y overflow-hidden rounded-xl border">
                    {unshareable.map((w) => (
                      <li
                        key={w.targetId}
                        className="flex items-center gap-2.5 px-3 py-2"
                      >
                        <ShieldOff className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate text-xs">
                          <span className="font-medium">
                            {w.appName || t("unnamedApp")}
                          </span>
                          {/* The title, when it says more than the name. */}
                          {w.title && w.title !== w.appName && (
                            <span
                              className="text-muted-foreground"
                              title={w.title}
                            >
                              {" · "}
                              {w.title}
                            </span>
                          )}
                        </span>
                        <span className="shrink-0 text-2xs text-muted-foreground">
                          {t(`notGrantable.${w.notGrantable}`)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {unshareable.some((w) => w.notGrantable === "codeg") && (
                    <p className="mt-2 text-2xs leading-snug text-muted-foreground">
                      {t("codegWhy")}
                    </p>
                  )}
                </CollapsibleContent>
              </Collapsible>
            )}
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  )
}
