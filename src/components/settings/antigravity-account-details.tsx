"use client"

import { useEffect, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import {
  acpAntigravityAccountInfo,
  acpAntigravityRefreshQuota,
  type AntigravityAccountInfo,
} from "@/lib/api"

const ACCOUNT_REFRESH_MS = 5000

export function AntigravityAccountDetails() {
  const t = useTranslations("AcpAgentSettings.antigravity.account")
  const locale = useLocale()
  const [account, setAccount] = useState<AntigravityAccountInfo | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)
  const requestVersion = useRef(0)

  useEffect(() => {
    let active = true
    let pending = false

    const refresh = async () => {
      if (
        pending ||
        refreshingRef.current ||
        document.visibilityState === "hidden"
      )
        return
      pending = true
      const version = requestVersion.current
      try {
        const next = await acpAntigravityAccountInfo()
        if (active && version === requestVersion.current) setAccount(next)
      } catch {
        if (active && version === requestVersion.current) {
          setAccount({ status: "unavailable" })
        }
      } finally {
        pending = false
      }
    }

    void refresh()
    // Cockpit Tools 和 CLI 都可以在 BeeCode 进程之外替换当前账号。
    const timer = window.setInterval(refresh, ACCOUNT_REFRESH_MS)
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      active = false
      requestVersion.current += 1
      window.clearInterval(timer)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [])

  const refreshQuota = async () => {
    const version = ++requestVersion.current
    refreshingRef.current = true
    setRefreshing(true)
    try {
      const next = await acpAntigravityRefreshQuota()
      if (version === requestVersion.current) setAccount(next)
    } catch {
      if (version === requestVersion.current) {
        setAccount((previous) => previous && { ...previous, quotas: null })
      }
    } finally {
      refreshingRef.current = false
      if (version === requestVersion.current) setRefreshing(false)
    }
  }

  const percent = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  })
  const count = new Intl.NumberFormat(locale)
  const dateTime = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  })
  const quotas = account?.quotas ?? []

  return (
    <section aria-label={t("title")} className="space-y-2 border-t pt-3">
      <h3 className="text-xs font-medium">{t("title")}</h3>
      {account?.status === "signedIn" ? (
        <>
          <div className="min-w-0 space-y-0.5 text-xs break-all">
            <p className="font-medium">
              {account.name || account.email || t("signedIn")}
            </p>
            {account.name && account.email && account.name !== account.email ? (
              <p className="text-muted-foreground">{account.email}</p>
            ) : null}
            {account.plan ? (
              <p className="text-muted-foreground">{account.plan}</p>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium">{t("quota")}</p>
            <Button
              disabled={refreshing}
              onClick={() => void refreshQuota()}
              size="sm"
              type="button"
              variant="outline"
            >
              {t(refreshing ? "refreshing" : "refresh")}
            </Button>
          </div>
          {quotas.length ? (
            <ul className="space-y-2">
              {quotas.map((quota, index) => {
                const { label, remainingFraction, remainingAmount, resetAt } =
                  quota
                const resetTime = resetAt ? Date.parse(resetAt) : NaN
                let remaining = t("quotaUnknown")
                if (remainingFraction != null) {
                  remaining = percent.format(remainingFraction)
                } else if (remainingAmount != null) {
                  remaining = count.format(remainingAmount)
                }
                return (
                  <li key={`${label}-${index}`} className="space-y-1 text-xs">
                    <div className="flex flex-wrap justify-between gap-x-2">
                      <span>{label}</span>
                      <span className="text-muted-foreground tabular-nums">
                        {remaining}
                      </span>
                    </div>
                    {remainingFraction != null ? (
                      <Progress
                        aria-label={label}
                        aria-valuetext={remaining}
                        value={remainingFraction * 100}
                      />
                    ) : null}
                    {Number.isFinite(resetTime) ? (
                      <p className="text-2xs text-muted-foreground tabular-nums">
                        {t("reset", { time: dateTime.format(resetTime) })}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="text-2xs text-muted-foreground">
              {t("quotaUnknown")}
            </p>
          )}
        </>
      ) : (
        <p className="text-2xs text-muted-foreground">
          {t(account?.status ?? "loading")}
        </p>
      )}
    </section>
  )
}
