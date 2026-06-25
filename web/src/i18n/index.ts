import i18n from "i18next"
import { initReactI18next } from "react-i18next"
import enUS from "./locales/en-US.json"
import zhCN from "./locales/zh-CN.json"

export const SUPPORTED_LOCALES = ["en-US", "zh-CN"] as const
export type Locale = (typeof SUPPORTED_LOCALES)[number]

const STORAGE_KEY = "loopat:locale"

function detectLocale(): Locale {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === "en-US" || stored === "zh-CN") return stored
  } catch {}
  // Default to Chinese; users opt into English via the language toggle (persisted).
  return "zh-CN"
}

export function getStoredLocale(): Locale {
  return detectLocale()
}

export function setStoredLocale(locale: Locale) {
  try {
    localStorage.setItem(STORAGE_KEY, locale)
  } catch {}
  void i18n.changeLanguage(locale)
}

void i18n.use(initReactI18next).init({
  resources: {
    "en-US": { translation: enUS },
    "zh-CN": { translation: zhCN },
  },
  lng: detectLocale(),
  fallbackLng: "en-US",
  interpolation: { escapeValue: false },
})

export default i18n
