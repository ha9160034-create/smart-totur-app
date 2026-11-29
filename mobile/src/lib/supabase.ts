import * as SecureStore from "expo-secure-store";
import { createClient } from "@supabase/supabase-js";

const DEFAULT_SUPABASE_URL = "https://xycfetyyytrnattjoqzv.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY =
  "sb_publishable_cPPlHfJQ56bj8TS11fpUhw_296cKKcm";

export const SUPABASE_URL = (
  process.env.EXPO_PUBLIC_SUPABASE_URL || DEFAULT_SUPABASE_URL
)
  .trim()
  .replace(/^["']|["']$/g, "")
  .replace(/\/+$/, "");

export const SUPABASE_ANON_KEY = (
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY
)
  .trim()
  .replace(/^["']|["']$/g, "");

// SecureStore enforces a strict 2048-byte limit per key on iOS/Android.
// Supabase Auth JWT sessions regularly exceed 2KB, so we transparently chunk them.
const CHUNK_SIZE = 1800;
const CHUNK_COUNT_SUFFIX = "__chunks";

function safeSecureKey(rawKey: string): string {
  // SecureStore keys allow only [A-Za-z0-9._-]
  return rawKey.replace(/[^A-Za-z0-9._-]/g, "_");
}

async function clearChunks(baseKey: string): Promise<void> {
  try {
    const countRaw = await SecureStore.getItemAsync(
      `${baseKey}${CHUNK_COUNT_SUFFIX}`
    );
    const count = countRaw ? parseInt(countRaw, 10) : 0;
    if (Number.isFinite(count) && count > 0) {
      for (let i = 0; i < count; i++) {
        await SecureStore.deleteItemAsync(`${baseKey}__c${i}`);
      }
    }
    await SecureStore.deleteItemAsync(`${baseKey}${CHUNK_COUNT_SUFFIX}`);
  } catch {
    // Non-fatal cleanup
  }
}

export const ChunkedSecureStoreAdapter = {
  async getItem(key: string): Promise<string | null> {
    const sk = safeSecureKey(key);
    try {
      const countRaw = await SecureStore.getItemAsync(
        `${sk}${CHUNK_COUNT_SUFFIX}`
      );
      if (countRaw) {
        const count = parseInt(countRaw, 10);
        if (Number.isFinite(count) && count > 0) {
          const parts: string[] = [];
          for (let i = 0; i < count; i++) {
            const part = await SecureStore.getItemAsync(`${sk}__c${i}`);
            if (part == null) return null;
            parts.push(part);
          }
          return parts.join("");
        }
      }
      return await SecureStore.getItemAsync(sk);
    } catch {
      return null;
    }
  },

  async setItem(key: string, value: string): Promise<void> {
    const sk = safeSecureKey(key);
    try {
      await clearChunks(sk);
      if (value.length <= CHUNK_SIZE) {
        await SecureStore.setItemAsync(sk, value);
        return;
      }
      await SecureStore.deleteItemAsync(sk).catch(() => {});
      const totalChunks = Math.ceil(value.length / CHUNK_SIZE);
      for (let i = 0; i < totalChunks; i++) {
        const slice = value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
        await SecureStore.setItemAsync(`${sk}__c${i}`, slice);
      }
      await SecureStore.setItemAsync(
        `${sk}${CHUNK_COUNT_SUFFIX}`,
        String(totalChunks)
      );
    } catch {
      // Never crash app if SecureStore is temporarily locked in background
    }
  },

  async removeItem(key: string): Promise<void> {
    const sk = safeSecureKey(key);
    try {
      await clearChunks(sk);
      await SecureStore.deleteItemAsync(sk);
    } catch {
      // Ignore missing key
    }
  },
};

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: ChunkedSecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
});

// ---------------------------------------------------------------------------
// Persistent Guest Trial Device ID & Local Credit Mirror (3 free credits)
// ---------------------------------------------------------------------------
const GUEST_ID_KEY = "lawh_guest_device_id";
const GUEST_CREDITS_KEY = "lawh_guest_trial_credits";
export const MAX_GUEST_CREDITS = 3;
export const MAX_DAILY_USER_CREDITS = 15;

function generateGuestUuid(): string {
  const randHex = (len: number) =>
    Array.from({ length: len }, () =>
      Math.floor(Math.random() * 16).toString(16)
    ).join("");
  return `guest-${randHex(8)}-${randHex(4)}-${randHex(4)}-${randHex(12)}`;
}

export async function getOrCreateGuestId(): Promise<string> {
  try {
    const existing = await SecureStore.getItemAsync(GUEST_ID_KEY);
    if (existing && existing.length >= 8) {
      return existing;
    }
    const created = generateGuestUuid();
    await SecureStore.setItemAsync(GUEST_ID_KEY, created);
    return created;
  } catch {
    return generateGuestUuid();
  }
}

export async function getLocalGuestCredits(): Promise<number> {
  try {
    const raw = await SecureStore.getItemAsync(GUEST_CREDITS_KEY);
    if (raw == null) return MAX_GUEST_CREDITS;
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return MAX_GUEST_CREDITS;
    return Math.max(0, Math.min(MAX_GUEST_CREDITS, parsed));
  } catch {
    return MAX_GUEST_CREDITS;
  }
}

export async function setLocalGuestCredits(remaining: number): Promise<void> {
  const clamped = Math.max(0, Math.min(MAX_GUEST_CREDITS, Math.floor(remaining)));
  try {
    await SecureStore.setItemAsync(GUEST_CREDITS_KEY, String(clamped));
  } catch {
    // Non-fatal
  }
}
