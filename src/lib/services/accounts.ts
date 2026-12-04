import { PUBLIC_SERVER_URL } from "$env/static/public";
import { requests } from "$lib/requests";
import { clearUserRsaPrivateKey } from "$lib/crypto-client";
import { organizationStore } from "$lib/stores";

export const checkEmail = async (email: string): Promise<boolean> => {
  const response = await fetch(`${PUBLIC_SERVER_URL}/accounts/check-email`, {
    method: "POST",
    body: JSON.stringify({ email }),
    headers: {
      "content-type": "application/json",
    },
  });

  if (!response.ok) {
    return true;
  }

  const payload = await response.json();
  return Boolean(payload?.data?.is_valid);
};

export const createAccount = async (
  name: string,
  email: string,
  cf_turnstile_token?: string
) => {
  const response = await fetch(`${PUBLIC_SERVER_URL}/accounts/create`, {
    method: "POST",
    body: JSON.stringify({
      name: name,
      email: email,
      cf_turnstile_token: cf_turnstile_token,
    }),
    headers: {
      "content-type": "application/json",
    },
  });

  const data = await response.json();

  if (response.ok) {
    return data;
  }

  throw { error: data.error, statusCode: response.status };
};

export const verifyAccount = async (tokenId: string) => {
  const response = await fetch(`${PUBLIC_SERVER_URL}/accounts/verify`, {
    method: "POST",
    body: JSON.stringify({ token_id: tokenId }),
    headers: {
      "content-type": "application/json",
    },
  });

  const data = await response.json();

  if (response.ok) {
    return data;
  }

  throw { error: data.error, code: data.code, statusCode: response.status };
};

export const setupAccount = async (
  email: string,
  loginHash: string,
  protectedSymmetricKey: string,
  hint: string,
  rsa_protected_key: string, // private key.
  rsa_public_key: string
) => {
  return await requests({
    method: "POST",
    url: `${PUBLIC_SERVER_URL}/accounts/setup`,
    payload: {
      email: email,
      protected_symmetric_key: protectedSymmetricKey,
      login_hash: loginHash,
      hint: hint,
      rsa_protected_private_key: rsa_protected_key,
      rsa_public_key: rsa_public_key,
    },
  });
};

export const loginAccount = async (
  email: string,
  loginHash: string,
  cf_turnstile_token: string
) => {
  return await requests({
    method: "POST",
    url: `${PUBLIC_SERVER_URL}/accounts/login`,
    payload: {
      email: email,
      login_hash: loginHash,
      cf_turnstile_token: cf_turnstile_token,
    },
    options: { credentials: "include" },
  });
};

export const logoutAccount = async () => {
  clearUserRsaPrivateKey();
  organizationStore.clear();
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem("rsa_protected_key");
    }
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem("rsa_protected_key");
    }
  } catch {
    // Ignore storage errors in non-browser environments
  }
  return await requests({
    method: "POST",
    url: `${PUBLIC_SERVER_URL}/accounts/logout`,
    options: { credentials: "include" },
  });
};

export const whoami = async () => {
  return await requests({
    method: "GET",
    url: `${PUBLIC_SERVER_URL}/accounts/whoami`,
    options: { credentials: "include" },
  });
};

export interface CachedWhoamiData {
  identity?: string;
  rsa_public_key?: string;
  [key: string]: unknown;
}

/** Reads and parses cached `/accounts/whoami` metadata from `localStorage`. */
export function readCachedWhoami(): CachedWhoamiData | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem("whoami");
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as CachedWhoamiData;
  } catch {
    return null;
  }
}

/**
 * Fetches `/accounts/whoami`, requires `auth === true`, strips `auth`,
 * caches it in `localStorage`, and returns it (or `null` if unauthenticated/malformed).
 */
export async function fetchAndCacheWhoami(): Promise<CachedWhoamiData | null> {
  const resp = await whoami();
  const data = resp?.data;
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    data.auth !== true
  ) {
    return null;
  }

  const payload: CachedWhoamiData = { ...data };
  delete payload.auth;

  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem("whoami", JSON.stringify(payload));
    } catch {
      // Ignore storage errors
    }
  }

  return payload;
}

export const unlock = async (loginHash: string) => {
  return await requests({
    method: "POST",
    url: `${PUBLIC_SERVER_URL}/accounts/unlock`,
    payload: { login_hash: loginHash },
    options: { credentials: "include" },
  });
};

export interface ChangePasswordParams {
  currentLoginHash: string;
  newLoginHash: string;
  newProtectedSymmetricKey: string;
  hint?: string;
  signal?: AbortSignal;
}

export const changePassword = async ({
  currentLoginHash,
  newLoginHash,
  newProtectedSymmetricKey,
  hint,
  signal,
}: ChangePasswordParams) => {
  const payload: {
    current_login_hash: string;
    new_login_hash: string;
    new_protected_symmetric_key: string;
    hint?: string;
  } = {
    current_login_hash: currentLoginHash,
    new_login_hash: newLoginHash,
    new_protected_symmetric_key: newProtectedSymmetricKey,
  };

  if (hint !== undefined) {
    payload.hint = hint;
  }

  const response = await requests({
    method: "POST",
    url: `${PUBLIC_SERVER_URL}/accounts/change-password`,
    payload,
    options: {
      credentials: "include",
      ...(signal ? { signal } : {}),
    },
  });

  if (
    !response ||
    typeof response !== "object" ||
    Array.isArray(response) ||
    !response.data ||
    typeof response.data !== "object" ||
    Array.isArray(response.data)
  ) {
    throw {
      error: "Invalid server response.",
      code: undefined,
      statusCode: 200,
    };
  }

  return response;
};
