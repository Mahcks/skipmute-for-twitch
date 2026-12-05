const browserApi = globalThis.browser ?? globalThis.chrome;
const VALIDATION_ALARM = "tvms-validate-token";
const VALIDATION_CACHE = "tvms-validation";
const CONSENT_ERROR = "Allow API data access in settings";
let migration = null;
let validated = null;
const pendingValidations = new Map();

// Migrate on startup and before reads, even if the options page is never opened.
function migrateCredentials() {
  if (migration) return migration;
  migration = (async () => {
    const synced = await browserApi.storage.sync.get({ helixToken: "" });
    if (!synced.helixToken) return;
    const local = await browserApi.storage.local.get({ helixToken: "" });
    if (!local.helixToken) await browserApi.storage.local.set({ helixToken: synced.helixToken });
    await browserApi.storage.sync.remove("helixToken");
  })().finally(() => { migration = null; });
  return migration;
}

async function loadCredentials() {
  await migrateCredentials();
  const [synced, local] = await Promise.all([
    browserApi.storage.sync.get({ helixClientId: "" }),
    browserApi.storage.local.get({ helixToken: "" })
  ]);
  return {
    clientId: String(synced.helixClientId ?? "").trim(),
    token: String(local.helixToken ?? "").trim().replace(/^Bearer\s+/i, "")
  };
}

async function requestJson(url, headers, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { ...options, headers, signal: controller.signal });
    return { status: response.status, ok: response.ok, payload: response.ok ? await response.json() : null };
  } catch {
    throw new Error(controller.signal.aborted ? "Twitch request timed out; try again" : "Twitch API unavailable; try again");
  } finally {
    clearTimeout(timer);
  }
}

// The session cache is keyed by a hash so a second copy of the token is never stored.
function canPersistValidation() {
  return Boolean(browserApi.storage.session && globalThis.crypto?.subtle && globalThis.TextEncoder);
}

async function credentialKey(clientId, token) {
  if (!canPersistValidation()) return `${clientId}\n${token}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${clientId}\n${token}`));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// MV3 workers are suspended after ~30s idle; storage.session keeps the cache across restarts.
async function cachedValidation(key) {
  if (validated?.key === key && Date.now() < validated.until) return validated.result;
  if (!canPersistValidation()) return null;
  try {
    const stored = (await browserApi.storage.session.get({ [VALIDATION_CACHE]: null }))[VALIDATION_CACHE];
    if (stored?.key === key && Date.now() < stored.until) {
      validated = stored;
      return stored.result;
    }
  } catch {}
  return null;
}

async function rememberValidation(entry) {
  validated = entry;
  if (!canPersistValidation()) return;
  try { await browserApi.storage.session.set({ [VALIDATION_CACHE]: entry }); } catch {}
}

async function forgetValidation() {
  validated = null;
  if (!browserApi.storage.session) return;
  try { await browserApi.storage.session.remove(VALIDATION_CACHE); } catch {}
}

async function validateCredentials(clientId, token, force = false) {
  if (typeof clientId !== "string" || typeof token !== "string" || !clientId.trim() || !token.trim()) {
    return { ok: false, error: "Enter both a Client ID and OAuth token" };
  }
  clientId = clientId.trim();
  token = token.trim().replace(/^Bearer\s+/i, "");
  if (!(await canUseApiData())) return { ok: false, error: CONSENT_ERROR };
  const key = await credentialKey(clientId, token);
  if (!force) {
    const cached = await cachedValidation(key);
    if (cached) return cached;
  }
  // Share one in-flight check between concurrent callers (startup, alarm, Helix fallback).
  let request = pendingValidations.get(key);
  if (!request) {
    request = requestValidation(key, clientId, token).finally(() => pendingValidations.delete(key));
    pendingValidations.set(key, request);
  }
  return request;
}

async function requestValidation(key, clientId, token) {
  try {
    const response = await requestJson("https://id.twitch.tv/oauth2/validate", { Authorization: `OAuth ${token}` });
    let result;
    if (response.status === 401) result = { ok: false, error: "OAuth token expired or invalid; replace it in settings" };
    else if (!response.ok) return { ok: false, error: `Token validation returned ${response.status}; try again` };
    else if (typeof response.payload?.client_id !== "string") return { ok: false, error: "Invalid Twitch validation response; try again" };
    else if (response.payload.client_id !== clientId) result = { ok: false, error: "Client ID does not match this OAuth token" };
    else if (!Number.isFinite(response.payload.expires_in) || response.payload.expires_in <= 0) result = { ok: false, error: "OAuth token expired or invalid; replace it in settings" };
    else result = { ok: true };
    if (!(await canUseApiData())) return { ok: false, error: CONSENT_ERROR };
    const lifetime = result.ok ? Math.min(3600000, response.payload.expires_in * 1000) : 60000;
    await rememberValidation({ key, result, until: Date.now() + lifetime });
    return result;
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function loadMutedSegments(videoId) {
  if (typeof videoId !== "string" || !/^\d+$/.test(videoId)) return { ok: false, error: "invalid VOD ID" };
  if (!(await canUseApiData(["browsingActivity"]))) return { ok: false, error: CONSENT_ERROR };
  let metadataError;
  try {
    // Twitch's public web client identifier is not an account credential.
    const response = await requestJson("https://gql.twitch.tv/gql", {
      "Client-ID": "kimne78kx3ncx6brgo4mv6wki5h1ko",
      "Content-Type": "application/json"
    }, {
      method: "POST",
      credentials: "omit",
      body: JSON.stringify([{
        operationName: "VideoPlayer_VODSeekbar",
        variables: { includePrivate: false, vodID: videoId },
        extensions: { persistedQuery: { version: 1, sha256Hash: "c67d32eba8f1c93b02e7efa6a278be46009e390ed5195c02dd0621e4c7ca14ac" } }
      }])
    });
    if (!response.ok) throw new Error(`Twitch metadata returned ${response.status}`);
    const result = response.payload?.[0];
    const video = result?.data?.video;
    if (result?.errors?.length || !video || video.id !== videoId ||
        !Number.isFinite(video.lengthSeconds) || video.lengthSeconds <= 0 ||
        !Object.hasOwn(video, "muteInfo")) throw new Error("VOD metadata unavailable");
    // A null connection is Twitch's response for a VOD with no muted intervals.
    const connection = video.muteInfo?.mutedSegmentConnection;
    if (video.muteInfo != null && !Object.hasOwn(video.muteInfo, "mutedSegmentConnection")) {
      throw new Error("Invalid Twitch muted metadata");
    }
    const segments = connection == null ? [] : connection.nodes;
    if (!Array.isArray(segments) || segments.some((segment) => !segment ||
        !Number.isFinite(segment.offset) || segment.offset < 0 ||
        !Number.isFinite(segment.duration) || segment.duration <= 0 ||
        segment.offset + segment.duration > video.lengthSeconds)) throw new Error("Invalid Twitch muted metadata");
    if (!(await canUseApiData(["browsingActivity"]))) return { ok: false, error: CONSENT_ERROR };
    return { ok: true, source: "graphql", segments: segments.map(({ offset, duration }) => ({ offset, duration })) };
  } catch (error) {
    metadataError = error.message;
  }
  const fallback = await loadHelixMutedSegments(videoId);
  if (fallback.ok) return fallback;
  // Helix is optional; missing Helix consent should not hide why Twitch metadata failed.
  return { ok: false, error: fallback.error && fallback.error !== CONSENT_ERROR ? fallback.error : metadataError };
}

// Load optional official metadata without exposing credentials to the page script.
async function loadHelixMutedSegments(videoId) {
  if (typeof videoId !== "string" || !/^\d+$/.test(videoId)) return { ok: false, error: "invalid VOD ID" };
  const { clientId, token } = await loadCredentials();
  if (!clientId || !token) return { ok: false, error: null };
  const validation = await validateCredentials(clientId, token);
  if (!validation.ok) return validation;
  if (!(await canUseApiData())) return { ok: false, error: CONSENT_ERROR };
  try {
    const response = await requestJson(`https://api.twitch.tv/helix/videos?id=${encodeURIComponent(videoId)}`, {
      "Client-Id": clientId,
      Authorization: `Bearer ${token}`
    });
    if (response.status === 401) {
      await forgetValidation();
      return { ok: false, error: "OAuth token expired or invalid; replace it in settings" };
    }
    if (!response.ok) return { ok: false, error: `official API returned ${response.status}` };
    const video = response.payload?.data?.[0];
    if (!video) return { ok: false, error: "VOD metadata unavailable" };
    if (video.muted_segments != null && !Array.isArray(video.muted_segments)) {
      return { ok: false, error: "Invalid Twitch muted metadata" };
    }
    return { ok: true, source: "helix", segments: video.muted_segments ?? [] };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function canUseApiData(types = ["authenticationInfo", "browsingActivity"]) {
  if (!browserApi.permissions?.getAll) return true;
  const permissions = await browserApi.permissions.getAll();
  return !Array.isArray(permissions.data_collection) ||
    types.every((type) => permissions.data_collection.includes(type));
}

async function maintainCredentials() {
  const { clientId, token } = await loadCredentials();
  if (!clientId || !token || !(await canUseApiData())) {
    await forgetValidation();
    await browserApi.alarms.clear(VALIDATION_ALARM);
    return;
  }
  // Alarms survive MV3 worker suspension; recreate only when absent.
  if (!(await browserApi.alarms.get(VALIDATION_ALARM))) {
    await browserApi.alarms.create(VALIDATION_ALARM, { periodInMinutes: 60 });
  }
  await validateCredentials(clientId, token);
}

function handleMessage(message, sender, sendResponse) {
  let request;
  if (message?.type === "tvms-load-muted-segments") request = loadMutedSegments(message.videoId);
  else if (message?.type === "tvms-validate-credentials" && sender?.url === browserApi.runtime.getURL("options.html")) {
    request = validateCredentials(message.clientId, message.token, true);
  } else if (message?.type === "tvms-migrate-credentials" && sender?.url === browserApi.runtime.getURL("options.html")) {
    request = migrateCredentials().then(() => ({ ok: true }));
  } else return;
  request.then(sendResponse, () => sendResponse({ ok: false, error: "Twitch metadata unavailable" }));
  return true;
}

if (globalThis.__TVMS_TEST__) {
  Object.assign(globalThis.__TVMS_TEST__, { loadMutedSegments, loadHelixMutedSegments, handleMessage, migrateCredentials, validateCredentials, maintainCredentials });
} else {
  browserApi.runtime.onMessage.addListener(handleMessage);
  browserApi.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === VALIDATION_ALARM) void maintainCredentials().catch(() => {});
  });
  browserApi.storage.onChanged.addListener((changes, area) => {
    if ((area === "sync" && "helixClientId" in changes) || (area === "local" && "helixToken" in changes)) {
      void forgetValidation().then(maintainCredentials).catch(() => {});
    }
  });
  browserApi.permissions.onAdded.addListener(() => { void maintainCredentials().catch(() => {}); });
  browserApi.permissions.onRemoved.addListener(() => { void maintainCredentials().catch(() => {}); });
  void maintainCredentials().catch(() => {});
}
