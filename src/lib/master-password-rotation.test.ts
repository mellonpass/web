import { afterEach, describe, expect, it, vi } from "vitest";
import { arrayBufferToBase64 } from "$lib/bytes";
import { createAbortError } from "$lib/change-password-derivation";
import * as cryptoClient from "$lib/crypto-client";
import {
  extractSymmetricKey,
  generateMasterKey,
  generateProtectedSymmetricKey,
  generateStretchedMasterKey,
} from "$lib/key-generation";
import * as keyGeneration from "$lib/key-generation";
import { getErrorMessage, requests } from "$lib/requests";
import {
  changePassword,
  fetchAndCacheWhoami,
  readCachedWhoami,
} from "$lib/services/accounts";
import { rotateMasterPassword } from "$lib/vaults";

function createSpyStorage() {
  const store = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, val: string) => {
      store.set(key, val);
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(() => {
      store.clear();
    }),
  };
}

describe("Master Password rotation service & orchestration", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("changePassword sends credentials: include, CSRF header, and optional hint", async () => {
    vi.stubGlobal("document", { cookie: "csrftoken=csrf-token-123" });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          user_email: "alice@mellonpass.test",
          message: "Master password updated successfully.",
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    // Without hint: hint key must be omitted
    const res1 = await changePassword({
      currentLoginHash: "curr-lh",
      newLoginHash: "new-lh",
      newProtectedSymmetricKey: "new-psk",
    });
    expect(res1.data.message).toBe("Master password updated successfully.");

    const [url1, init1] = fetchMock.mock.calls[0];
    expect(url1).toBe("http://localhost:8000/accounts/change-password");
    expect(init1.method).toBe("POST");
    expect(init1.credentials).toBe("include");
    expect(init1.headers["X-CSRFToken"]).toBe("csrf-token-123");
    const body1 = JSON.parse(init1.body as string);
    expect(body1).toEqual({
      current_login_hash: "curr-lh",
      new_login_hash: "new-lh",
      new_protected_symmetric_key: "new-psk",
    });
    expect("hint" in body1).toBe(false);
    expect("signal" in init1).toBe(false);

    // With hint: hint key is included
    await changePassword({
      currentLoginHash: "curr-lh",
      newLoginHash: "new-lh",
      newProtectedSymmetricKey: "new-psk",
      hint: "My childhood pet",
    });
    const body2 = JSON.parse(fetchMock.mock.calls[1][1].body as string);
    expect(body2.hint).toBe("My childhood pet");

    // Wrong current password (422) propagates error & statusCode
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      statusText: "Unprocessable Entity",
      json: async () => ({ error: "Invalid current master password." }),
    });
    await expect(
      changePassword({
        currentLoginHash: "wrong-lh",
        newLoginHash: "new-lh",
        newProtectedSymmetricKey: "new-psk",
      })
    ).rejects.toEqual({
      error: "Invalid current master password.",
      code: undefined,
      statusCode: 422,
    });
  });

  it("rotateMasterPassword zeroes all temporary key buffers on success and never touches storage", async () => {
    const email = "bob@mellonpass.test";
    const oldPassword = "OldBobPassword!2025";
    const newPassword = "NewBobPassword!2026#";

    const oldMk = await generateMasterKey(email, oldPassword);
    const oldMkBase64 = arrayBufferToBase64(oldMk);
    const oldSmk = await generateStretchedMasterKey(oldMk);
    const oldPsk = await generateProtectedSymmetricKey(oldSmk);
    const oldEpsk = oldPsk.toBase64();
    const expectedSk = await extractSymmetricKey(oldMkBase64, oldEpsk);

    const localStorageSpy = createSpyStorage();
    const sessionStorageSpy = createSpyStorage();
    vi.stubGlobal("localStorage", localStorageSpy);
    vi.stubGlobal("sessionStorage", sessionStorageSpy);
    vi.stubGlobal("document", { cookie: "csrftoken=tok-abc" });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          user_email: email,
          message: "Master password updated successfully.",
        },
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    // Track derived keys & extracted SK buffers to assert they are zeroed
    const origDerive = cryptoClient.deriveChangePasswordKeysAsync;
    let capturedDerived: cryptoClient.ChangePasswordDerivedKeys | null = null;
    vi.spyOn(cryptoClient, "deriveChangePasswordKeysAsync").mockImplementation(
      async (...args) => {
        const res = await origDerive(...args);
        capturedDerived = res;
        return res;
      }
    );

    const origExtract = keyGeneration.extractSymmetricKey;
    let capturedSkBuffer: Uint8Array | null = null;
    vi.spyOn(keyGeneration, "extractSymmetricKey").mockImplementation(
      async (mkArg, pskArg) => {
        const res = await origExtract(mkArg, pskArg);
        capturedSkBuffer = res.keybuffer;
        return res;
      }
    );

    const result = await rotateMasterPassword({
      email,
      currentMasterPassword: oldPassword,
      newMasterPassword: newPassword,
      currentMkBase64: oldMkBase64,
      currentEpsk: oldEpsk,
      hint: "Favorite mountain",
    });

    expect(result.aborted).toBe(false);
    expect(result.newMkBase64).toBeTruthy();
    expect(result.newEpsk).toBeTruthy();

    // Never persisted to localStorage or sessionStorage
    expect(localStorageSpy.setItem).not.toHaveBeenCalled();
    expect(sessionStorageSpy.setItem).not.toHaveBeenCalled();

    // All temporary key buffers were zeroed
    expect(capturedDerived).not.toBeNull();
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);
    expect(capturedSkBuffer).not.toBeNull();
    expect(capturedSkBuffer!.every((b) => b === 0)).toBe(true);

    // Unwrapping with returned newMkBase64 & newEpsk yields exact same SK
    vi.restoreAllMocks();
    const rotatedSk = await extractSymmetricKey(
      result.newMkBase64!,
      result.newEpsk!
    );
    expect(rotatedSk.keybuffer).toEqual(expectedSk.keybuffer);

    // Old password cannot unwrap newEpsk
    await expect(
      extractSymmetricKey(oldMkBase64, result.newEpsk!)
    ).rejects.toThrow("Invalid MAC signature!");

    oldMk.fill(0);
    oldSmk.zero();
    expectedSk.zero();
    rotatedSk.zero();
  }, 30_000);

  it("rotateMasterPassword zeroes all temporary key buffers when API rejects (wrong current password) or aborts", async () => {
    const email = "carol@mellonpass.test";
    const realPassword = "CarolRealPassword!2025";
    const wrongCurrentPassword = "WrongAttemptPassword!2025";
    const newPassword = "CarolNewPassword!2026#";

    const realMk = await generateMasterKey(email, realPassword);
    const realMkBase64 = arrayBufferToBase64(realMk);
    const realSmk = await generateStretchedMasterKey(realMk);
    const realPsk = await generateProtectedSymmetricKey(realSmk);
    const realEpsk = realPsk.toBase64();

    const localStorageSpy = createSpyStorage();
    const sessionStorageSpy = createSpyStorage();
    vi.stubGlobal("localStorage", localStorageSpy);
    vi.stubGlobal("sessionStorage", sessionStorageSpy);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      statusText: "Unprocessable Entity",
      json: async () => ({ error: "Invalid current master password." }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const origDerive = cryptoClient.deriveChangePasswordKeysAsync;
    let capturedDerived: cryptoClient.ChangePasswordDerivedKeys | null = null;
    vi.spyOn(cryptoClient, "deriveChangePasswordKeysAsync").mockImplementation(
      async (...args) => {
        const res = await origDerive(...args);
        capturedDerived = res;
        return res;
      }
    );

    const origExtract = keyGeneration.extractSymmetricKey;
    let capturedSkBuffer: Uint8Array | null = null;
    vi.spyOn(keyGeneration, "extractSymmetricKey").mockImplementation(
      async (mkArg, pskArg) => {
        const res = await origExtract(mkArg, pskArg);
        capturedSkBuffer = res.keybuffer;
        return res;
      }
    );

    await expect(
      rotateMasterPassword({
        email,
        currentMasterPassword: wrongCurrentPassword,
        newMasterPassword: newPassword,
        currentMkBase64: realMkBase64,
        currentEpsk: realEpsk,
      })
    ).rejects.toEqual({
      error: "Invalid current master password.",
      code: undefined,
      statusCode: 422,
    });

    // Temporary key buffers must be zeroed even on error
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);
    expect(capturedSkBuffer!.every((b) => b === 0)).toBe(true);
    expect(localStorageSpy.setItem).not.toHaveBeenCalled();
    expect(sessionStorageSpy.setItem).not.toHaveBeenCalled();

    // Abort mid-request via AbortController forwards signal, rejects fetch, zeroes buffers, and returns { aborted: true }
    const abortController = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      expect(init.signal).toBe(abortController.signal);
      abortController.abort();
      throw createAbortError();
    });

    const abortedResult = await rotateMasterPassword({
      email,
      currentMasterPassword: realPassword,
      newMasterPassword: newPassword,
      currentMkBase64: realMkBase64,
      currentEpsk: realEpsk,
      signal: abortController.signal,
    });

    expect(abortedResult).toEqual({
      aborted: true,
      newMkBase64: null,
      newEpsk: null,
      response: null,
    });
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);
    expect(capturedSkBuffer!.every((b) => b === 0)).toBe(true);

    // Abort signaled after server commit (200 OK) preserves rotated keys to prevent client/server desync
    const postCommitAbortController = new AbortController();
    fetchMock.mockImplementationOnce(async (_url, init) => {
      expect(init.signal).toBe(postCommitAbortController.signal);
      postCommitAbortController.abort();
      return {
        ok: true,
        json: async () => ({
          data: {
            user_email: email,
            message: "Master password updated successfully.",
          },
        }),
      };
    });

    const postCommitResult = await rotateMasterPassword({
      email,
      currentMasterPassword: realPassword,
      newMasterPassword: newPassword,
      currentMkBase64: realMkBase64,
      currentEpsk: realEpsk,
      signal: postCommitAbortController.signal,
    });

    expect(postCommitResult.aborted).toBe(false);
    expect(postCommitResult.newMkBase64).toBeTruthy();
    expect(postCommitResult.newEpsk).toBeTruthy();
    expect(postCommitResult.response).toEqual({
      data: {
        user_email: email,
        message: "Master password updated successfully.",
      },
    });
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);
    expect(capturedSkBuffer!.every((b) => b === 0)).toBe(true);

    realMk.fill(0);
    realSmk.zero();
  }, 30_000);

  it("rotateMasterPassword validates required inputs and handles pre-aborted signals", async () => {
    await expect(
      rotateMasterPassword({
        email: "",
        currentMasterPassword: "OldPassword!2025",
        newMasterPassword: "NewPassword!2026",
        currentMkBase64: "mk",
        currentEpsk: "epsk",
      })
    ).rejects.toThrow("Account email is unavailable. Please sign in again.");

    await expect(
      rotateMasterPassword({
        email: "dana@mellonpass.test",
        currentMasterPassword: "OldPassword!2025",
        newMasterPassword: "NewPassword!2026",
        currentMkBase64: "",
        currentEpsk: "epsk",
      })
    ).rejects.toThrow(
      "Vault is locked. Please unlock your vault and try again."
    );

    await expect(
      rotateMasterPassword({
        email: "dana@mellonpass.test",
        currentMasterPassword: "OldPassword!2025",
        newMasterPassword: "NewPassword!2026",
        currentMkBase64: "mk",
        currentEpsk: "",
      })
    ).rejects.toThrow(
      "Vault is locked. Please unlock your vault and try again."
    );

    const deriveSpy = vi.spyOn(cryptoClient, "deriveChangePasswordKeysAsync");
    const preAborted = new AbortController();
    preAborted.abort();

    const preAbortedResult = await rotateMasterPassword({
      email: "dana@mellonpass.test",
      currentMasterPassword: "OldPassword!2025",
      newMasterPassword: "NewPassword!2026",
      currentMkBase64: "mk",
      currentEpsk: "epsk",
      signal: preAborted.signal,
    });

    expect(preAbortedResult).toEqual({
      aborted: true,
      newMkBase64: null,
      newEpsk: null,
      response: null,
    });
    expect(deriveSpy).not.toHaveBeenCalled();
  });

  it("requests() handles non-JSON error bodies and empty HTTP/2 statusText", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: "Bad Gateway",
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: "",
        json: async () => {
          throw new SyntaxError("Unexpected end of JSON input");
        },
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      requests({ method: "GET", url: "http://localhost:8000/test" })
    ).rejects.toEqual({
      error: "Bad Gateway",
      code: undefined,
      statusCode: 502,
    });

    await expect(
      requests({ method: "GET", url: "http://localhost:8000/test" })
    ).rejects.toEqual({
      error: "Request failed.",
      code: undefined,
      statusCode: 500,
    });
  });

  it("getErrorMessage formats Marshmallow object field errors and array errors", () => {
    expect(
      getErrorMessage(
        {
          error: {
            hint: ["Longer than maximum length 50."],
            current_login_hash: "Missing data for required field.",
          },
          statusCode: 400,
        },
        "Fallback error"
      )
    ).toBe(
      "hint: Longer than maximum length 50. current_login_hash: Missing data for required field."
    );

    expect(
      getErrorMessage({ error: ["Bad request", "Try again"] }, "Fallback error")
    ).toBe("Bad request; Try again");

    expect(getErrorMessage({ error: [] }, "Fallback error")).toBe(
      "Fallback error"
    );
  });

  it("requests() rejects non-JSON 200 OK, allows 204 No Content, and changePassword() rejects malformed 200 OK", async () => {
    const jsonSpy = vi.fn().mockRejectedValue(new SyntaxError("Unexpected <"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: jsonSpy,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 204,
        json: jsonSpy,
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: null }),
      });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      requests({ method: "GET", url: "http://localhost:8000/test" })
    ).rejects.toEqual({
      error: "Invalid server response.",
      code: undefined,
      statusCode: 200,
    });
    expect(jsonSpy).toHaveBeenCalledTimes(1);

    const noContent = await requests({
      method: "DELETE",
      url: "http://localhost:8000/test",
    });
    expect(noContent).toBeNull();
    expect(jsonSpy).toHaveBeenCalledTimes(1);

    await expect(
      changePassword({
        currentLoginHash: "curr-lh",
        newLoginHash: "new-lh",
        newProtectedSymmetricKey: "new-psk",
      })
    ).rejects.toEqual({
      error: "Invalid server response.",
      code: undefined,
      statusCode: 200,
    });

    await expect(
      changePassword({
        currentLoginHash: "curr-lh",
        newLoginHash: "new-lh",
        newProtectedSymmetricKey: "new-psk",
      })
    ).rejects.toEqual({
      error: "Invalid server response.",
      code: undefined,
      statusCode: 200,
    });
  });

  it("rotateMasterPassword handles isAborted() transitions and non-signal AbortError branches while zeroing buffers", async () => {
    const email = "eve@mellonpass.test";
    const password = "EveRealPassword!2025";
    const newPassword = "EveNewPassword!2026#";

    const mk = await generateMasterKey(email, password);
    const mkBase64 = arrayBufferToBase64(mk);
    const smk = await generateStretchedMasterKey(mk);
    const psk = await generateProtectedSymmetricKey(smk);
    const epsk = psk.toBase64();

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    let capturedDerived: cryptoClient.ChangePasswordDerivedKeys | null = null;
    let capturedSkBuffer: Uint8Array | null = null;

    // 1. isAborted flips true right after deriveChangePasswordKeysAsync resolves (no AbortSignal)
    let abortAfterDerive = false;
    const origDerive = cryptoClient.deriveChangePasswordKeysAsync;
    vi.spyOn(cryptoClient, "deriveChangePasswordKeysAsync").mockImplementation(
      async (...args) => {
        const res = await origDerive(...args);
        capturedDerived = res;
        abortAfterDerive = true;
        return res;
      }
    );

    const resAfterDerive = await rotateMasterPassword({
      email,
      currentMasterPassword: password,
      newMasterPassword: newPassword,
      currentMkBase64: mkBase64,
      currentEpsk: epsk,
      isAborted: () => abortAfterDerive,
    });
    expect(resAfterDerive).toEqual({
      aborted: true,
      newMkBase64: null,
      newEpsk: null,
      response: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);
    vi.restoreAllMocks();

    // 2. isAborted flips true right after extractSymmetricKey resolves (before changePassword)
    let abortAfterExtract = false;
    vi.spyOn(cryptoClient, "deriveChangePasswordKeysAsync").mockImplementation(
      async (...args) => {
        const res = await origDerive(...args);
        capturedDerived = res;
        return res;
      }
    );
    const origExtract = keyGeneration.extractSymmetricKey;
    vi.spyOn(keyGeneration, "extractSymmetricKey").mockImplementation(
      async (mkArg, pskArg) => {
        const res = await origExtract(mkArg, pskArg);
        capturedSkBuffer = res.keybuffer;
        abortAfterExtract = true;
        return res;
      }
    );

    const resAfterExtract = await rotateMasterPassword({
      email,
      currentMasterPassword: password,
      newMasterPassword: newPassword,
      currentMkBase64: mkBase64,
      currentEpsk: epsk,
      isAborted: () => abortAfterExtract,
    });
    expect(resAfterExtract).toEqual({
      aborted: true,
      newMkBase64: null,
      newEpsk: null,
      response: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(capturedSkBuffer!.every((b) => b === 0)).toBe(true);
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);

    // 3. isAborted flips true while fetch rejects with a non-AbortError (kills || -> && mutation)
    abortAfterExtract = false;
    let abortDuringFetch = false;
    vi.spyOn(keyGeneration, "extractSymmetricKey").mockImplementation(
      async (mkArg, pskArg) => {
        const res = await origExtract(mkArg, pskArg);
        capturedSkBuffer = res.keybuffer;
        return res;
      }
    );
    fetchMock.mockImplementationOnce(async () => {
      abortDuringFetch = true;
      throw new TypeError("Failed to fetch");
    });

    const resNonAbortErr = await rotateMasterPassword({
      email,
      currentMasterPassword: password,
      newMasterPassword: newPassword,
      currentMkBase64: mkBase64,
      currentEpsk: epsk,
      isAborted: () => abortDuringFetch,
    });
    expect(resNonAbortErr).toEqual({
      aborted: true,
      newMkBase64: null,
      newEpsk: null,
      response: null,
    });
    expect(capturedSkBuffer!.every((b) => b === 0)).toBe(true);
    expect(capturedDerived!.newMasterKey.every((b) => b === 0)).toBe(true);
    expect(
      capturedDerived!.newStretchedMasterKey.keybuffer.every((b) => b === 0)
    ).toBe(true);

    // 4. fetch throws AbortError while signal and isAborted remain false
    fetchMock.mockImplementationOnce(async () => {
      throw createAbortError();
    });
    const resAbortErrorOnly = await rotateMasterPassword({
      email,
      currentMasterPassword: password,
      newMasterPassword: newPassword,
      currentMkBase64: mkBase64,
      currentEpsk: epsk,
      isAborted: () => false,
    });
    expect(resAbortErrorOnly).toEqual({
      aborted: true,
      newMkBase64: null,
      newEpsk: null,
      response: null,
    });

    mk.fill(0);
    smk.zero();
  }, 30_000);

  it("readCachedWhoami and fetchAndCacheWhoami safely parse, strip auth, and cache whoami data", async () => {
    const localStorageSpy = createSpyStorage();
    vi.stubGlobal("localStorage", localStorageSpy);

    expect(readCachedWhoami()).toBeNull();

    localStorageSpy.setItem("whoami", "{invalid-json");
    expect(readCachedWhoami()).toBeNull();

    localStorageSpy.setItem("whoami", JSON.stringify(["not-an-object"]));
    expect(readCachedWhoami()).toBeNull();

    for (const primitive of ["null", '"alice"', "123"]) {
      localStorageSpy.setItem("whoami", primitive);
      expect(readCachedWhoami()).toBeNull();
    }

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            identity: "alice@mellonpass.test",
            rsa_public_key: "pub-key-b64",
            auth: true,
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            identity: "AnonymousUser",
            auth: false,
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: null,
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: [],
        }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const fetched = await fetchAndCacheWhoami();
    expect(fetched).toEqual({
      identity: "alice@mellonpass.test",
      rsa_public_key: "pub-key-b64",
    });
    expect("auth" in fetched!).toBe(false);
    expect(readCachedWhoami()).toEqual({
      identity: "alice@mellonpass.test",
      rsa_public_key: "pub-key-b64",
    });

    // Unauthenticated or malformed payloads must return null and preserve existing cache
    expect(await fetchAndCacheWhoami()).toBeNull();
    expect(await fetchAndCacheWhoami()).toBeNull();
    expect(await fetchAndCacheWhoami()).toBeNull();
    expect(readCachedWhoami()).toEqual({
      identity: "alice@mellonpass.test",
      rsa_public_key: "pub-key-b64",
    });
  });
});
