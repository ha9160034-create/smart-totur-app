import * as SecureStore from "expo-secure-store";

const BYOK_API_KEY_STORAGE_KEY = "lawh_byok_gemini_key";
const BYOK_ENABLED_STORAGE_KEY = "lawh_byok_enabled";

const PLAUSIBLE_GEMINI_KEY_REGEX = /^[A-Za-z0-9_\-.]+$/;

export interface ByokConfig {
  apiKey: string;
  enabled: boolean;
}

/**
 * Trims surrounding whitespace and strips all ASCII control characters and
 * internal whitespace so the key is safe for HTTP headers and SecureStore.
 */
export function sanitizeGeminiApiKey(raw: string): string {
  if (typeof raw !== "string") {
    return "";
  }
  return raw.trim().replace(/[\x00-\x1F\x7F\s]+/g, "");
}

/**
 * Checks whether a Gemini API key has a plausible length (20..128) and
 * consists solely of allowed ASCII key characters.
 */
export function isPlausibleGeminiKey(raw: string): boolean {
  const cleaned = sanitizeGeminiApiKey(raw);
  return (
    cleaned.length >= 20 &&
    cleaned.length <= 128 &&
    PLAUSIBLE_GEMINI_KEY_REGEX.test(cleaned)
  );
}

/**
 * Masks an API key for UI display (e.g. "AIza••••••9xQ2") so the full secret
 * is never rendered in plain text.
 */
export function maskApiKey(raw: string): string {
  const cleaned = sanitizeGeminiApiKey(raw);
  if (!cleaned) {
    return "";
  }
  if (cleaned.length <= 8) {
    return "••••••";
  }
  return `${cleaned.slice(0, 4)}••••••${cleaned.slice(-4)}`;
}

/**
 * Loads the persisted BYOK configuration from encrypted SecureStore.
 * Resilient to storage errors; guarantees `enabled` is true only when a
 * non-empty plausible API key is present.
 */
export async function loadByokConfig(): Promise<ByokConfig> {
  try {
    const [rawKey, rawEnabled] = await Promise.all([
      SecureStore.getItemAsync(BYOK_API_KEY_STORAGE_KEY),
      SecureStore.getItemAsync(BYOK_ENABLED_STORAGE_KEY),
    ]);

    const apiKey = rawKey ? sanitizeGeminiApiKey(rawKey) : "";
    if (!apiKey || !isPlausibleGeminiKey(apiKey)) {
      return { apiKey: "", enabled: false };
    }

    const enabled = rawEnabled === "1" || rawEnabled === "true";
    return { apiKey, enabled };
  } catch {
    return { apiKey: "", enabled: false };
  }
}

/**
 * Sanitizes and persists the Gemini API key and enabled toggle in SecureStore.
 * Returns the normalized ByokConfig that was saved.
 */
export async function saveByokKey(
  apiKey: string,
  enabled: boolean = true
): Promise<ByokConfig> {
  const cleaned = sanitizeGeminiApiKey(apiKey);
  if (!cleaned) {
    await clearByokKey();
    return { apiKey: "", enabled: false };
  }

  const effectiveEnabled = Boolean(enabled) && isPlausibleGeminiKey(cleaned);
  await SecureStore.setItemAsync(BYOK_API_KEY_STORAGE_KEY, cleaned);
  await SecureStore.setItemAsync(
    BYOK_ENABLED_STORAGE_KEY,
    effectiveEnabled ? "1" : "0"
  );

  return { apiKey: cleaned, enabled: effectiveEnabled };
}

/**
 * Persists the BYOK enabled flag cleanly as "1" or "0".
 */
export async function setByokEnabled(enabled: boolean): Promise<void> {
  try {
    await SecureStore.setItemAsync(
      BYOK_ENABLED_STORAGE_KEY,
      enabled ? "1" : "0"
    );
  } catch {
    // Non-fatal if SecureStore is temporarily locked
  }
}

/**
 * Removes both the saved API key and enabled flag from SecureStore.
 */
export async function clearByokKey(): Promise<void> {
  try {
    await Promise.all([
      SecureStore.deleteItemAsync(BYOK_API_KEY_STORAGE_KEY).catch(() => {}),
      SecureStore.deleteItemAsync(BYOK_ENABLED_STORAGE_KEY).catch(() => {}),
    ]);
  } catch {
    // Ignore missing keys or cleanup errors
  }
}
