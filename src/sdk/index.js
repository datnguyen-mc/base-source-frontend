// =============================================================
// vibexClient SDK
// ================== helpers ==================
// Language of a page from its URL: the first path segment when it is a language code —
function langFromUrl(url) {
  try {
    const segment = new URL(url, "http://localhost").pathname.split("/")[1] || "";
    return /^[a-z]{2}(?:-[a-z]{2,4})?$/i.test(segment) ? segment.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}
function ensureBase(url) {
  return url.endsWith("/") ? url : url + "/";
}

function arrToCsv(v) {
  return !v ? undefined : Array.isArray(v) ? v.join(",") : v;
}

function clean(o) {
  const c = { ...o };
  Object.keys(c).forEach((k) => c[k] === undefined && delete c[k]);
  return c;
}

function isFileLike(v) {
  return (
    (typeof File !== "undefined" && v instanceof File) ||
    (typeof Blob !== "undefined" && v instanceof Blob)
  );
}
function isFormDataLike(v) {
  return typeof FormData !== "undefined" && v instanceof FormData;
}
function hasFileLikeDeep(v) {
  if (!v || typeof v !== "object") return false;
  if (isFormDataLike(v) || isFileLike(v)) return true;
  if (Array.isArray(v)) return v.some(hasFileLikeDeep);
  for (const val of Object.values(v)) if (hasFileLikeDeep(val)) return true;
  return false;
}

function objectToFormData(obj, form = new FormData(), ns) {
  if (obj == null) return form;

  if (isFileLike(obj)) {
    form.append(ns || "file", obj);
    return form;
  }

  if (Array.isArray(obj)) {
    obj.forEach((v, i) => {
      const key = ns ? `${ns}[${i}]` : String(i);
      if (isFileLike(v)) form.append(key, v);
      else if (typeof v === "object" && v !== null)
        objectToFormData(v, form, key);
      else form.append(key, v == null ? "" : String(v));
    });
    return form;
  }

  if (typeof obj === "object") {
    Object.entries(obj).forEach(([k, v]) => {
      const key = ns ? `${ns}[${k}]` : k;
      if (v == null) return;
      if (isFileLike(v)) form.append(key, v);
      else if (typeof v === "object") objectToFormData(v, form, key);
      else form.append(key, String(v));
    });
    return form;
  }

  form.append(ns || "value", String(obj));
  return form;
}

// ================== http layer ==================
// Set once redirectToLogin has reloaded the page in place; cleared by a successful
// sign-in / session check, so a failing app can reload at most once and never loop.
const LOGIN_RELOAD_KEY = "vx_login_reload";

// Send the user to the right login page (shared by auth.redirectToLogin and the 401 handler).
// reloadIfSamePage=false skips step 5, so the 401 handler can never start a reload loop.
async function redirectToLogin({ reloadIfSamePage = true } = {}) {
  if (typeof window === "undefined") return;
  const { pathname, search } = window.location;

  // 1. Current page, so the user comes back here after logging in
  const currentPage = pathname + search;

  // 2. Check whether the app has a user login page (dynamic import avoids a circular import).
  // /admin/login is always routed in App.jsx, so admin pages need no check.
  let hasUserLogin = false;
  try {
    const { pagesConfig } = await import("@/pages.config");
    hasUserLogin = Boolean(pagesConfig?.Pages?.login);
  } catch {
    // route map unavailable → fall back to home
  }

  // 3. Pick the destination
  const isAdminPage = /^\/admin(\/|$)/i.test(pathname);
  let target = "/";
  if (isAdminPage) {
    target = "/admin/login";
  } else if (hasUserLogin) {
    target = `/login?next=${encodeURIComponent(currentPage)}`;
  }

  // 4. Destination differs from the current page → navigate
  const clean = (path) => (path.replace(/\/+$/, "") || "/").toLowerCase();
  const targetPath = target.split("?")[0];
  if (clean(targetPath) !== clean(pathname)) {
    window.location.replace(target);
    return;
  }

  // 5. Already on the destination (e.g. the token expired while on /login):
  // reload once so the app re-checks auth, never again until a successful sign-in.
  if (!reloadIfSamePage) return;
  try {
    if (sessionStorage.getItem(LOGIN_RELOAD_KEY)) return;
    sessionStorage.setItem(LOGIN_RELOAD_KEY, "1");
  } catch {
    return; // can't remember a previous reload → don't risk a loop
  }
  window.location.reload();
}

// ================== guest tokens ==================
// The platform's paid features (AI, voice, email, SMS, chat) are billed to the
// app's owner. For a visitor who is not signed in, the platform can ask for a
// guest token: proof that a person passed a bot check in this app. The SDK
// gets one when needed (GET guest/config → bot check → POST guest/token),
// keeps it for this tab until shortly before it expires, and sends it as
// `x-app-guest-token` on a visitor's calls.
const GUEST_TOKEN_HEADER = "x-app-guest-token";
const GUEST_TOKEN_RETRY_CODES = [
  "GUEST_TOKEN_REQUIRED",
  "GUEST_TOKEN_INVALID",
  "GUEST_TOKEN_EXHAUSTED",
];
const GUEST_TOKEN_STORAGE_KEY = "vx_guest_token";

function hasSignedInUser() {
  try {
    return !!localStorage.getItem("access_token");
  } catch {
    return false;
  }
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      if (existing.dataset.vxLoaded === "1") return resolve();
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("script failed")), { once: true });
      return;
    }
    const el = document.createElement("script");
    el.src = src;
    el.async = true;
    el.defer = true;
    el.onload = () => {
      el.dataset.vxLoaded = "1";
      resolve();
    };
    el.onerror = () => reject(new Error("bot check script failed to load"));
    document.head.appendChild(el);
  });
}

// The bot check's answer for this page, or "" when none is configured.
async function runBotCheck(conf) {
  if (typeof window === "undefined" || !conf || !conf.siteKey) return "";
  const action = conf.action || "guest_token";
  if (conf.provider === "recaptcha_v3") {
    if (!window.grecaptcha?.execute) {
      await loadScriptOnce(
        `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(conf.siteKey)}`
      );
    }
    await new Promise((resolve) => window.grecaptcha.ready(resolve));
    return window.grecaptcha.execute(conf.siteKey, { action });
  }
  if (conf.provider === "turnstile") {
    if (!window.turnstile?.render) {
      await loadScriptOnce("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
    }
    return new Promise((resolve, reject) => {
      // Invisible unless Cloudflare needs the visitor to click.
      const holder = document.createElement("div");
      holder.style.cssText = "position:fixed;right:12px;bottom:12px;z-index:2147483647";
      document.body.appendChild(holder);
      let widgetId = null;
      const finish = (fn) => (value) => {
        try {
          if (widgetId !== null) window.turnstile.remove(widgetId);
        } catch { }
        holder.remove();
        fn(value);
      };
      widgetId = window.turnstile.render(holder, {
        sitekey: conf.siteKey,
        action,
        appearance: "interaction-only",
        callback: finish(resolve),
        "error-callback": finish(() => reject(new Error("bot check failed"))),
        "timeout-callback": finish(() => reject(new Error("bot check timed out"))),
      });
    });
  }
  return "";
}

// `http` must point at `.../v1/<projectKey>` (the functions client).
function createGuest(http) {
  let confPromise = null;
  let current = null; // { token, expiresAt } (seconds)
  let pending = null;

  const readStored = () => {
    if (current) return current;
    try {
      const raw = sessionStorage.getItem(GUEST_TOKEN_STORAGE_KEY);
      current = raw ? JSON.parse(raw) : null;
    } catch {
      current = null;
    }
    return current;
  };
  const isFresh = (entry) =>
    !!entry?.token && Number(entry.expiresAt) - 60 > Math.floor(Date.now() / 1000);

  const loadConfig = () => {
    if (!confPromise) {
      confPromise = http
        .request("guest/config", { method: "GET" })
        .then((res) => res?.data ?? res)
        .catch(() => {
          confPromise = null; // try again next time
          return null;
        });
    }
    return confPromise;
  };

  const fetchToken = async () => {
    const conf = await loadConfig();
    if (!conf || conf.mode === "off") return null;
    const botToken = conf.provider && conf.provider !== "none" ? await runBotCheck(conf) : "";
    const res = await http.request("guest/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botToken ? { botToken } : {}),
    });
    const data = res?.data ?? res;
    if (!data?.token) return null;
    current = { token: data.token, expiresAt: Number(data.expiresAt) || 0 };
    try {
      sessionStorage.setItem(GUEST_TOKEN_STORAGE_KEY, JSON.stringify(current));
    } catch { }
    return current.token;
  };

  /** The token this tab holds, if still valid; never fetches. */
  const cached = () => {
    if (typeof window === "undefined" || hasSignedInUser()) return null;
    const entry = readStored();
    return isFresh(entry) ? entry.token : null;
  };

  /**
   * A guest token for a visitor who is not signed in, fetched when this tab
   * has none (or `force`: the platform refused the one it had). null when
   * signed in, when the platform does not use guest tokens, or when none
   * could be had.
   */
  const getToken = async ({ force = false } = {}) => {
    if (typeof window === "undefined" || hasSignedInUser()) return null;
    if (!force) {
      const held = cached();
      if (held) return held;
    } else {
      current = null;
      try {
        sessionStorage.removeItem(GUEST_TOKEN_STORAGE_KEY);
      } catch { }
    }
    if (!pending) {
      pending = fetchToken()
        .catch((err) => {
          console.warn("[vibexClient SDK] guest token unavailable:", err?.message || err);
          return null;
        })
        .finally(() => {
          pending = null;
        });
    }
    return pending;
  };

  /**
   * fetch() for code that calls the platform's paid features itself: adds the
   * guest token for a visitor who is not signed in, and retries once with a
   * new token when the platform answers 401 with a GUEST_TOKEN_* code.
   */
  const guestFetch = async (input, init = {}) => {
    const send = async (force) => {
      const token = await getToken({ force });
      if (!token) return fetch(input, init);
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      headers.set(GUEST_TOKEN_HEADER, token);
      return fetch(input, { ...init, headers });
    };
    const res = await send(false);
    if (res.status !== 401 || hasSignedInUser()) return res;
    const code = await res
      .clone()
      .json()
      .then((body) => body?.error_code)
      .catch(() => null);
    return GUEST_TOKEN_RETRY_CODES.includes(code) ? send(true) : res;
  };

  /** Forget the token (e.g. after sign-in). */
  const clear = () => {
    current = null;
    try {
      sessionStorage.removeItem(GUEST_TOKEN_STORAGE_KEY);
    } catch { }
  };

  return { getToken, cached, fetch: guestFetch, clear };
}

function createHttp(cfg) {
  const fetchImpl = cfg.fetchImpl ?? fetch;
  const storageKey = "access_token";
  let token =
    cfg.token ??
    (typeof window !== "undefined"
      ? localStorage.getItem(storageKey) ?? undefined
      : undefined);

  const setToken = (t, save = true) => {
    token = t;
    if (typeof window !== "undefined" && save) {
      if (t) localStorage.setItem(storageKey, t);
      else localStorage.removeItem(storageKey);
    }
  };

  const buildUrl = (path, q) => {
    const u = new URL(path, ensureBase(cfg.serverUrl));
    if (q)
      Object.entries(q).forEach(
        ([k, v]) => v != null && u.searchParams.append(k, String(v))
      );
    return u.toString();
  };

  const getRequestLang = () => {
    if (typeof window === "undefined") return undefined;
    try {
      // The page's language from its URL first (/ko/san-pham/… → "ko"), then the defaults.
      const lang =
        langFromUrl(window.location.href) ||
        localStorage.getItem("i18nextLng") ||
        window.navigator?.languages?.[0] ||
        window.navigator?.language ||
        "ko";
      return lang.split("-")[0];
    } catch {
      return "ko";
    }
  };

  // `retried`: this call already failed once with 401 and was renewed (see below).
  const request = async (path, init = {}, retried = false) => {
    const url = buildUrl(path, init.query);
    const currentToken = typeof window !== "undefined" ? (localStorage.getItem(storageKey) ?? token) : token;
    // A visitor who is not signed in: the guest token this tab already holds,
    // if any (see createGuest). Never fetched here — only after the platform
    // asks for one (the 401 below).
    const guestToken = !currentToken && cfg._guest?.cached ? cfg._guest.cached() : null;
    let res;
    try {
      res = await fetchImpl(url, {
        ...init,
        headers: {
          Accept: "application/json",
          ...(init.headers || {}),
          ...(currentToken ? { Authorization: `Bearer ${currentToken}` } : {}),
          // Add language header
          ...(typeof window !== "undefined" ? { "Accept-Language": getRequestLang() } : {}),
          // Add timezone offset header
          ...(typeof window !== "undefined" ? { "x-timezone-offset": String(-(new Date().getTimezoneOffset())) } : {}),
          // Add X-App-Id header if configured
          ...(cfg.appId ? { "X-App-Id": cfg.appId } : {}),
          ...(guestToken ? { [GUEST_TOKEN_HEADER]: guestToken } : {}),
        },
      });
    } catch {
      // No answer at all (offline, DNS, a dropped connection).
      // vibex.auth.me() turns this into a thrown status 0 (see createAuth).
      return undefined;
    }

    if (res.status === 204) return undefined;

    const ct = res.headers.get("content-type") || "";
    const text = await res.text();

    let data = text;
    const looksJson =
      ct.includes("application/json") || ct.includes("application/problem+json");

    if (looksJson) {
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch { }
    }

    // A visitor's call the platform wants a (new) guest token for: get one
    // (bot check included) and retry once. An edge function relays the
    // module's code with status 400 (the platform turns a function's 401 into
    // 400), hence both statuses.
    if (
      (res.status === 401 || res.status === 400) &&
      !currentToken &&
      !retried &&
      cfg._guest?.getToken &&
      GUEST_TOKEN_RETRY_CODES.includes(data?.error_code)
    ) {
      const fresh = await cfg._guest.getToken({ force: true }).catch(() => null);
      if (fresh) return request(path, init, true);
    }

    // unauthorized → auto redirect
    if (res.status === 401) {
      console.warn(`[vibexClient SDK] Unauthorized (${res.status})`);

      token = undefined;

      // Only an expired session (a token was sent) on a non-auth call redirects:
      // anonymous visitors stay put, and auth/* errors (wrong password, …) reach the caller.
      const isAuthCall = /(^|\/)auth\//.test(path);

      // An access token lasts 7 days. Before signing the user out, renew the
      // session once with the stored refresh token and retry this call (all
      // calls failing at once share one renewal). Sign-in, refresh and logout
      // answers are never retried: their 401 is the answer.
      const renewable = !isAuthCall || /(^|\/)auth\/(me|update-profile)$/.test(path);
      if (currentToken && !retried && renewable && cfg._session?.renew) {
        let renewed = false;
        try {
          renewed = await cfg._session.renew(currentToken);
        } catch {
          renewed = "unreachable";
        }
        if (renewed === true) return request(path, init, true);
        if (renewed === "unreachable") {
          // The renewal could not reach the server (no answer, a 5xx), which
          // says nothing about the session. Keep it, and report a temporary
          // failure (status 0) rather than a 401 that would sign the user out.
          // No `data`: the 401 body ("sign in again") would contradict the
          // kept session if the app showed it.
          throw {
            name: "vibexClientError",
            message: "Could not renew the session. Check the connection and try again.",
            status: 0,
            code: "SESSION_RENEWAL_UNAVAILABLE",
          };
        }
      }

      // `background`: a call the user did not ask for (vibex.push) never signs them out;
      // the next call of the app does, when the session is really over.
      if (typeof window !== "undefined" && currentToken && !isAuthCall && !init.background) {
        try {
          localStorage.removeItem(storageKey);
          localStorage.removeItem("refresh_token");
          localStorage.removeItem("user");
        } catch { }
        redirectToLogin({ reloadIfSamePage: false }).catch(() => { });
      }

      throw {
        name: "vibexClientError",
        // Surface the SERVER's message (e.g. "Invalid email or password" on a
        // failed login) instead of a generic "Unauthorized", so the app can
        // show the real reason via `err.message`.
        message: data?.message || data?.title || "Unauthorized",
        status: res.status,
        data,
      };
    }

    if (!res.ok) {
      throw {
        name: "vibexClientError",
        message: data?.message || data?.title || "Request failed",
        status: data?.status ?? res.status,
        data,
      };
    }

    // A working session again → allow redirectToLogin one in-place reload next time
    if (typeof window !== "undefined" && /(^|\/)auth\/(login|register|me|refresh)$/.test(path)) {
      try { sessionStorage.removeItem(LOGIN_RELOAD_KEY); } catch { }
      cfg._session?.onSignedIn?.();
    }

    return looksJson ? data : text;
  };

  return { request, setToken, getConfig: () => ({ serverUrl: cfg.serverUrl }) };
}

// =============================================================
// FIX: GET vs POST logic for DynamicModule
// =============================================================
function createDynamicModule(basePath, http) {
  return new Proxy(
    {},
    {
      get(_target, rawMethod) {
        const method = String(rawMethod);

        return async (...args) => {
          let path = basePath;
          let last = args[args.length - 1];
          if (last?.filter) last.filter = JSON.stringify(last.filter);
          if (last?.sort) last.sort = JSON.stringify(last.sort);
          // pure GET methods
          const GET_METHODS = ["list", "filter", "search", "count", "paging"];

          // Determine GET vs POST properly
          if (GET_METHODS.includes(method)) {
            return http.request(`${path}/${method}`, {
              method: "GET",
              query: clean(last),
            });
          }

          // default dynamic behavior
          const hasBody =
            last &&
            typeof last === "object" &&
            !Array.isArray(last) &&
            !isFileLike(last) &&
            !isFormDataLike(last) &&
            !hasFileLikeDeep(last);

          const body = hasBody ? last : undefined;
          const pathParams = hasBody ? args.slice(0, -1) : args;

          if (pathParams.length)
            path += "/" + pathParams.map(encodeURIComponent).join("/");

          path += "/" + encodeURIComponent(method);

          // multipart cases
          if (isFormDataLike(body)) {
            return http.request(path, {
              method: "POST",
              body,
            });
          }
          if (isFileLike(body) || hasFileLikeDeep(body)) {
            const fd = objectToFormData(body);
            return http.request(path, {
              method: "POST",
              body: fd,
            });
          }

          if (body) {
            return http.request(path, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            });
          }

          return http.request(path, { method: "GET" });
        };
      },
    }
  );
}

// =============================================================
// Entities Module — FIXED GET/POST RULES
// =============================================================
function createEntities(http) {
  return new Proxy(
    {},
    {
      get(_t, entityName) {
        const entity = String(entityName);
        return new Proxy(
          {},
          {
            get(_t2, rawMethod) {
              const method = String(rawMethod);
              return async (...args) => {
                switch (method) {
                  case "list":
                    // GET /<entity>/list — returns an ARRAY. Pass
                    // { filter, sort, limit, page, fields }; filter/sort are
                    // JSON-encoded (server whitelists filter keys to real
                    // schema fields) and the entity read-policy is enforced.
                    return http.request(`${entity}/list`, {
                      method: "GET",
                      query: clean({
                        filter: args[0]?.filter
                          ? JSON.stringify(args[0].filter)
                          : undefined,
                        sort: args[0]?.sort
                          ? JSON.stringify(args[0].sort)
                          : undefined,
                        limit: args[0]?.limit,
                        page: args[0]?.page,
                        fields: arrToCsv(args[0]?.fields),
                        populate: args[0]?.populate === false ? undefined : 1,
                      }),
                    });

                  case "paging":
                    return http.request(`${entity}/paging`, {
                      method: "GET",
                      query: clean({
                        page: args[0]?.page,
                        // The server pages by `limit` (max 100); `pageSize` is
                        // the SDK's name for it and is still sent as-is.
                        limit: args[0]?.limit ?? args[0]?.pageSize,
                        pageSize: args[0]?.pageSize,
                        filter: args[0]?.filter ? JSON.stringify(args[0].filter) : undefined,
                        sort: args[0]?.sort ? JSON.stringify(args[0].sort) : undefined,
                        fields: arrToCsv(args[0]?.fields),
                        populate: args[0]?.populate === false ? undefined : 1,
                      }),
                    });

                  case "get":
                    return http.request(
                      `${entity}/${encodeURIComponent(args[0])}/get`,
                      {
                        method: "GET",
                        query: clean({ populate: args[1]?.populate === false ? undefined : 1 }),
                      }
                    );

                  case "create": {
                    const data = args[0];
                    if (isFormDataLike(data)) {
                      return http.request(`${entity}`, {
                        method: "POST",
                        body: data,
                      });
                    }
                    if (isFileLike(data) || hasFileLikeDeep(data)) {
                      const fd = objectToFormData(data);
                      return http.request(`${entity}/create`, {
                        method: "POST",
                        body: fd,
                      });
                    }
                    return http.request(`${entity}/create`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(data),
                    });
                  }

                  case "update": {
                    const id = args[0];
                    const data = args[1];
                    if (isFormDataLike(data)) {
                      return http.request(`${entity}/${id}`, {
                        method: "POST",
                        body: data,
                      });
                    }
                    if (isFileLike(data) || hasFileLikeDeep(data)) {
                      const fd = objectToFormData(data);
                      return http.request(`${entity}/${id}/update`, {
                        method: "POST",
                        body: fd,
                      });
                    }
                    return http.request(`${entity}/${id}/update`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(data),
                    });
                  }

                  case "delete":
                    return http.request(`${entity}/${args[0]}/delete`, {
                      method: "GET",
                    });

                  // NOTE: the client `increment` op was REMOVED. Counters
                  // (like/comment/view) are NOT bumped from the client — they are
                  // derived SERVER-SIDE by a TRIGGER from a policy-gated source
                  // row (e.g. a `Like`), so a `counter:true` field can never be
                  // written or spammed by the client.

                  // Fetch one record by id (alias of get()).
                  // Usage: entities.Post.findById(id) -> record | null
                  case "findById":
                    return http.request(
                      `${entity}/${encodeURIComponent(args[0])}/get`,
                      {
                        method: "GET",
                        query: clean({ populate: args[1]?.populate === false ? undefined : 1 }),
                      }
                    );

                  // Find records where <field> === <value>.
                  // Usage: entities.User.findByField("email", "a@b.com")
                  //        entities.Order.findByField("status", "paid", { sort: { created_at: -1 }, limit: 20 })
                  // Returns an ARRAY. The field must be a real schema field
                  // (server whitelists filter keys); the entity read-policy is
                  // enforced (owner-scope + read-mask), so you only get rows you
                  // may read.
                  case "findByField": {
                    const field = args[0];
                    const value = args[1];
                    const opts = args[2] || {};
                    return http.request(`${entity}/list`, {
                      method: "GET",
                      query: clean({
                        filter: JSON.stringify({ [field]: value }),
                        sort: opts.sort ? JSON.stringify(opts.sort) : undefined,
                        limit: opts.limit,
                        page: opts.page,
                        fields: arrToCsv(opts.fields),
                        populate: opts.populate === false ? undefined : 1,
                      }),
                    });
                  }

                  // Find the FIRST record where <field> === <value>, or null.
                  // Usage: const u = await entities.User.findOneByField("email", email)
                  case "findOneByField": {
                    const field = args[0];
                    const value = args[1];
                    const res = await http.request(`${entity}/list`, {
                      method: "GET",
                      query: clean({
                        filter: JSON.stringify({ [field]: value }),
                        limit: 1,
                        populate: 1,
                      }),
                    });
                    const arr = Array.isArray(res) ? res : (res?.data ?? []);
                    return arr.length ? arr[0] : null;
                  }

                  // Find records matching MULTIPLE conditions (ANDed).
                  // Usage: entities.Order.findByFields({ userId, status: "paid" })
                  //        entities.Order.findByFields({ status: "paid" }, { sort: { created_at: -1 }, limit: 50 })
                  // Returns an ARRAY. Filter keys must be real schema fields
                  // (server whitelists them) and the read-policy is enforced.
                  case "findByFields": {
                    const filter = args[0] || {};
                    const opts = args[1] || {};
                    return http.request(`${entity}/list`, {
                      method: "GET",
                      query: clean({
                        filter: JSON.stringify(filter),
                        sort: opts.sort ? JSON.stringify(opts.sort) : undefined,
                        limit: opts.limit,
                        page: opts.page,
                        fields: arrToCsv(opts.fields),
                        populate: opts.populate === false ? undefined : 1,
                      }),
                    });
                  }

                  // Find the FIRST record matching a general filter object, or null.
                  // Usage: const o = await entities.Order.findOne({ userId, status: "pending" })
                  case "findOne": {
                    const filter = args[0] || {};
                    const opts = args[1] || {};
                    const res = await http.request(`${entity}/list`, {
                      method: "GET",
                      query: clean({
                        filter: JSON.stringify(filter),
                        sort: opts.sort ? JSON.stringify(opts.sort) : undefined,
                        limit: 1,
                        populate: 1,
                      }),
                    });
                    const arr = Array.isArray(res) ? res : (res?.data ?? []);
                    return arr.length ? arr[0] : null;
                  }

                  // Many rows by id in as few calls as possible — the cure for
                  // "N+1" (a list of posts, then each author fetched on its own).
                  // One `list` call per 100 distinct ids instead of one per row.
                  // Usage: const authors = await entities.User.findByIds(posts.map((p) => p.authorId))
                  //        const byId = new Map(authors.map((u) => [String(u.id), u]))
                  // Same for any field (a natural key or a foreign key, where one
                  // value may match many rows — those are paged through):
                  //        const stock = await entities.Stock.findByFieldIn("productId", productIds)
                  // `opts`: `filter` (extra conditions, ANDed), `fields`, `populate`.
                  case "findByIds":
                  case "findByFieldIn": {
                    const byId = method === "findByIds";
                    const field = byId ? "id" : args[0];
                    const values = byId ? args[0] : args[1];
                    const opts = (byId ? args[1] : args[2]) || {};
                    const keys = [
                      ...new Set(
                        (Array.isArray(values) ? values : []).filter(
                          (v) => v !== undefined && v !== null && v !== ""
                        )
                      ),
                    ];
                    const PAGE = 100; // the server's max rows per `list` call
                    const rows = [];
                    for (let i = 0; i < keys.length; i += PAGE) {
                      const filter = JSON.stringify({
                        ...(opts.filter || {}),
                        [field]: { $in: keys.slice(i, i + PAGE) },
                      });
                      // Sequential on purpose: each app has a per-second request budget.
                      for (let page = 1; page <= 50; page++) {
                        const res = await http.request(`${entity}/list`, {
                          method: "GET",
                          query: clean({
                            filter,
                            limit: PAGE,
                            page,
                            fields: arrToCsv(opts.fields),
                            populate: opts.populate === false ? undefined : 1,
                          }),
                        });
                        const arr = Array.isArray(res) ? res : (res?.data ?? []);
                        rows.push(...arr);
                        // ids are unique: a chunk never holds more rows than keys.
                        if (byId || arr.length < PAGE) break;
                      }
                    }
                    return rows;
                  }

                  // ---- Bulk ops (each row/id is policy-enforced server-side) ----
                  // entities.Product.createMany([{...}, {...}])
                  case "createMany":
                    return http.request(`${entity}/createMany`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ items: args[0] || [] }),
                    });

                  // Create-or-update by id: items WITH an existing id → update,
                  // else → create. entities.Product.upsertMany([{ id, ... }, {...}])
                  case "upsertMany":
                    return http.request(`${entity}/upsertMany`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ items: args[0] || [] }),
                    });

                  // Delete a list of ids (each ownership-checked; foreign ids are
                  // skipped). entities.Product.deleteMany([id1, id2, ...])
                  case "deleteMany":
                    return http.request(`${entity}/deleteMany`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ ids: args[0] || [] }),
                    });

                  default:
                    return http.request(`${entity}`, {
                      method: "GET",
                      query: clean(args[0]),
                    });
                }
              };
            },
          }
        );
      },
    }
  );
}

// =============================================================
// Integrations Module
// =============================================================
function createIntegrations(http) {
  return new Proxy(
    {},
    {
      get(_t, pkgName) {
        const pkg = String(pkgName);
        return new Proxy(
          {},
          {
            get(_t2, actionName) {
              const action = String(actionName);

              return async (data) => {
                if (isFormDataLike(data)) {
                  return http.request(`integrations/${pkg}/${action}`, {
                    method: "POST",
                    body: data,
                  });
                }

                if (isFileLike(data) || hasFileLikeDeep(data)) {
                  const fd = objectToFormData(data);
                  return http.request(`integrations/${pkg}/${action}`, {
                    method: "POST",
                    body: fd,
                  });
                }

                return http.request(`integrations/${pkg}/${action}`, {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(data ?? {}),
                });
              };
            },
          }
        );
      },
    }
  );
}

// =============================================================
// Auth Module
// =============================================================
function createAuth(http, cfg) {
  return new Proxy(
    {},
    {
      get(_t, methodName) {
        const name = String(methodName);

        return async (...args) => {
          switch (name) {
            case "register": {
              const res = await http.request("auth/register", {
                method: "POST",
                // Ask for a refresh token (servers without support ignore it).
                headers: { "Content-Type": "application/json", "x-vibex-refresh": "1" },
                body: JSON.stringify(args[0] ?? {}),
              });
              const data = res?.data?.data || res?.data || res;
              if (data?.token) localStorage.setItem("access_token", data.token);
              if (data?.refreshToken) localStorage.setItem("refresh_token", data.refreshToken);
              if (data?.user) localStorage.setItem("user", JSON.stringify(data.user));
              return res;
            }

            case "login": {
              const payload =
                typeof args[0] === "string"
                  ? { email: args[0], password: args[1] }
                  : args[0];

              const res = await http.request("auth/login", {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-vibex-refresh": "1" },
                body: JSON.stringify(payload),
              });
              const data = res?.data?.data || res?.data || res;
              if (data?.token) localStorage.setItem("access_token", data.token);
              if (data?.refreshToken) localStorage.setItem("refresh_token", data.refreshToken);
              if (data?.user) localStorage.setItem("user", JSON.stringify(data.user));
              return res;
            }

            case "me": {
              const res = await http.request("auth/me", { method: "GET" });
              // No answer at all resolves undefined, which callers read as
              // "signed out" and then cleared a valid session. Throw a
              // network error (status 0) instead. The SDK's own auth/me reads
              // (the social-login profile, updateMe) keep resolving undefined.
              if (res === undefined) {
                throw {
                  name: "vibexClientError",
                  message: "Network error",
                  status: 0,
                  code: "NETWORK_ERROR",
                };
              }
              return res;
            }

            case "refresh": {
              let stored = null;
              try {
                stored = localStorage.getItem("refresh_token");
              } catch {
                // storage unavailable
              }
              const res = await http.request("auth/refresh", {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-vibex-refresh": "1" },
                body: JSON.stringify(args[0] ?? (stored ? { refreshToken: stored } : {})),
              });
              // { success, data: { token, refreshToken? } }: the old token is retired,
              // so store the new ones now.
              const data = res?.data?.data || res?.data || res;
              if (data?.token) http.setToken(data.token, true);
              if (data?.refreshToken) localStorage.setItem("refresh_token", data.refreshToken);
              return res;
            }

            case "changePassword":
              return http.request("auth/change-password", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(args[0] ?? {}),
              });

            case "updateProfile":
              return http.request("auth/update-profile", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(args[0] ?? {}),
              });

            case "verify":
              return http.request("auth/verify", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(args[0] ?? {}),
              });

            case "updateMe":
              return http.request("auth/me", {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(args[0]),
              });

            case "logout":
              // Server-side session invalidation FIRST: ask the backend to
              // revoke this token (Redis denylist) so it can no longer be used
              // even before it expires. The current token is still set, so
              // http.request() attaches it as the Bearer credential to revoke.
              // Best-effort: a network/API error must NOT trap the user in a
              // logged-in state, so we always clear locally afterwards.
              try {
                let refreshToken = null;
                try {
                  refreshToken = localStorage.getItem("refresh_token");
                } catch {
                  // storage unavailable
                }
                await Promise.allSettled([
                  http.request("auth/logout", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    // The refresh token is revoked too.
                    body: JSON.stringify(refreshToken ? { refreshToken } : {}),
                  }),
                  // This user's notifications must not reach whoever uses the browser next.
                  cfg._push?.signOut(),
                ]);
              } catch (_) {
                // ignore — proceed to clear local session regardless
              }
              http.setToken(undefined, true);
              if (typeof window !== "undefined") {
                localStorage.removeItem("access_token");
                localStorage.removeItem("refresh_token");
                localStorage.removeItem("user");
                window.location.href = "/";
              }
              return;

            case "setToken":
              return http.setToken(args[0], args[1]);

            case "redirectToLogin":
              return redirectToLogin();

            case "loginWithSocial": {
              const provider = args[0];
              const options = args[1] ?? {};
              if (typeof window === "undefined") return;

              // 1. Nhận diện Platform Domain thông minh để redirect Google (Sử dụng window.location.origin để tự động hỗ trợ localhost, preview và custom domains)
              const platformDomain = window.location.origin;

              // 2. Xử lý Google OAuth
              if (provider === "google") {
                const googleClientId = cfg.appId;
                const redirectUri = `${platformDomain}/oauth/google`;
                const state = JSON.stringify({
                  domain: window.location.origin,
                  from_url: window.location.href,
                });
                const googleOAuthUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${googleClientId}&redirect_uri=${encodeURIComponent(
                  redirectUri
                )}&response_type=token&scope=openid+email+profile&prompt=select_account&include_granted_scopes=true&state=${encodeURIComponent(
                  state
                )}`;
                window.location.href = googleOAuthUrl;
                return;
              }

              // 3. Xử lý các provider khác qua Gateway
              const callbackUri = options.callbackUri || "/auth/callback";
              // The module gateway of this app's own API (/v1/api/modules on the
              // serverUrl host), so the app stays in its own environment and domain.
              const gatewayBaseUrl = `${
                cfg.authServerUrl ||
                `${new URL(http.getConfig().serverUrl).origin}/v1/api/modules`
              }/auth`;
              window.location.href = `${gatewayBaseUrl}/login/${provider}?appId=${cfg.appId}&redirectUri=${encodeURIComponent(
                callbackUri
              )}`;
              return;
            }

            case "handleSocialCallback": {
              const provider = args[0];
              const options = args[1] ?? {};
              if (typeof window === "undefined") return { success: false, error: "Window is undefined" };

              let finalToken = null;
              let finalUser = null;

              if (provider === "google") {
                const hash = window.location.hash;
                if (!hash) {
                  throw new Error("Không tìm thấy thông tin xác thực từ Google trong URL.");
                }

                const params = new URLSearchParams(hash.substring(1));
                const accessToken = params.get("access_token");
                const errorMsg = params.get("error");

                if (errorMsg) {
                  throw new Error(`Lỗi từ Google: ${errorMsg}`);
                }

                if (!accessToken) {
                  throw new Error("Không thể lấy được Access Token của tài khoản Google.");
                }

                // Lấy thông tin user từ Google
                const googleUserRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
                  headers: {
                    Authorization: `Bearer ${accessToken}`,
                  },
                });

                if (!googleUserRes.ok) {
                  throw new Error("Xác thực tài khoản Google thất bại, không thể lấy thông tin profile.");
                }

                const googleUser = await googleUserRes.json();
                const { email, name, picture, sub } = googleUser;

                if (!email) {
                  throw new Error("Không thể lấy được địa chỉ email từ tài khoản Google.");
                }

                // Step 1: Register-First
                let registerData = null;
                let registerRes = null;
                try {
                  registerRes = await fetch(`${http.getConfig().serverUrl}/auth/register`, {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                    },
                    body: JSON.stringify({
                      email: email,
                      password: sub,
                      name: name || email.split("@")[0],
                      avatar: picture || "",
                      metadata: {
                        googleSub: sub,
                        provider: "google",
                      },
                    }),
                  });
                  registerData = await registerRes.json();
                } catch (regErr) {
                  console.warn("[SDK Auth] Gọi API register gặp lỗi kết nối:", regErr);
                }

                const isRegisterSuccess =
                  registerRes &&
                  registerRes.ok &&
                  (registerData?.success === true || registerData?.data?.success === true);

                if (isRegisterSuccess) {
                  if (registerData?.data?.success === true) {
                    finalToken = registerData?.data?.data?.token || registerData?.data?.token;
                    finalUser = registerData?.data?.data?.user || registerData?.data?.user;
                  } else {
                    finalToken = registerData?.data?.token || registerData?.token;
                    finalUser = registerData?.data?.user || registerData?.user;
                  }
                } else {
                  // Step 2: Fallback to Login
                  const errorMessage = registerData?.data?.message || registerData?.message || "";
                  const isUserAlreadyExists =
                    registerRes?.status === 401 ||
                    errorMessage.toLowerCase().includes("already exists") ||
                    errorMessage.toLowerCase().includes("tồn tại");

                  if (isUserAlreadyExists) {
                    const loginRes = await fetch(`${http.getConfig().serverUrl}/auth/login`, {
                      method: "POST",
                      headers: {
                        "Content-Type": "application/json",
                      },
                      body: JSON.stringify({
                        email: email,
                        password: sub,
                      }),
                    });

                    const loginResData = await loginRes.json();
                    const isLoginSuccess =
                      loginRes.ok &&
                      (loginResData?.success === true || loginResData?.data?.success === true);

                    if (isLoginSuccess) {
                      if (loginResData?.data?.success === true) {
                        finalToken = loginResData?.data?.data?.token || loginResData?.data?.token;
                        finalUser = loginResData?.data?.data?.user || loginResData?.data?.user;
                      } else {
                        finalToken = loginResData?.data?.token || loginResData?.token;
                        finalUser = loginResData?.data?.user || loginResData?.user;
                      }
                    } else {
                      throw new Error(loginResData?.data?.message || loginResData?.message || "Đăng nhập tài khoản thất bại.");
                    }
                  } else {
                    throw new Error(errorMessage || "Đăng ký tài khoản tự động thất bại.");
                  }
                }
              } else {
                // Các provider khác
                const searchParams = new URLSearchParams(window.location.search);
                const token = searchParams.get("token");
                const googleAccessToken = searchParams.get("google_access_token");
                const errorMsg = searchParams.get("error");

                if (errorMsg) {
                  throw new Error(errorMsg);
                }

                finalToken = token;

                if (googleAccessToken) {
                  const loginRes = await http.request("auth/login", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      provider_type: "google",
                      provider_token: googleAccessToken,
                    }),
                  });
                  const loginData = loginRes?.data?.data || loginRes?.data || loginRes;
                  if (loginData?.token) {
                    finalToken = loginData.token;
                  } else {
                    throw new Error("Xác thực tài khoản qua Gateway thất bại.");
                  }
                }

                if (!finalToken) {
                  throw new Error("Không nhận được phiên xác thực JWT từ hệ thống.");
                }

                http.setToken(finalToken, true);
                const meRes = await http.request("auth/me", { method: "GET" });
                finalUser = meRes?.data?.data || meRes?.data || meRes;
              }

              if (!finalToken) {
                throw new Error("Không lấy được phiên đăng nhập JWT.");
              }

              http.setToken(finalToken, true);
              localStorage.setItem("access_token", finalToken);
              if (finalUser) {
                localStorage.setItem("user", JSON.stringify(finalUser));
              }

              return { success: true, token: finalToken, user: finalUser };
            }

            default: {
              const payload = args[0];
              const isPlainObject =
                payload !== null &&
                typeof payload === "object" &&
                !Array.isArray(payload);
              if (payload !== undefined && !isPlainObject) {
                console.warn(
                  `[vibexClient SDK] auth.${name}() expects an object payload, ignoring:`,
                  payload
                );
              }
              return http.request(`auth/${name}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(isPlainObject ? payload : {}),
              });
            }
          }
        };
      },
    }
  );
}

// =============================================================
// Functions Module — Edge Function Invocation
// =============================================================
function createFunctions(http) {
  /**
   * Invoke an edge function by name.
   * @param {string} functionName - The function slug (e.g. "weather", "stripe-webhook")
   * @param {object} [options] - Request options
   * @param {string} [options.method="POST"] - HTTP method (GET, POST, PUT, DELETE)
   * @param {object} [options.body] - Request body (for POST/PUT)
   * @param {object} [options.query] - Query parameters (for GET)
   * @param {object} [options.headers] - Additional headers
   * @returns {Promise<any>} Response data
   */
  const invoke = async (functionName, options = {}) => {
    const method = (options.method || "POST").toUpperCase();
    const init = { method };

    if (options.query) {
      init.query = options.query;
    }

    if (options.headers) {
      init.headers = { ...options.headers };
    }

    if (options.body && method !== "GET" && method !== "HEAD") {
      init.headers = {
        "Content-Type": "application/json",
        ...(init.headers || {}),
      };
      init.body = JSON.stringify(options.body);
    }

    return http.request(`functions/${encodeURIComponent(functionName)}`, init);
  };

  // Allow both client.functions.invoke("name", opts)
  // and client.functions.name(data) shorthand
  return new Proxy(
    { invoke },
    {
      get(target, prop) {
        if (prop in target) return target[prop];

        const fnName = String(prop);
        return async (data, options = {}) => {
          return invoke(fnName, {
            ...options,
            body: data,
          });
        };
      },
    }
  );
}

// =============================================================
// RBAC Module — roles / permissions / menus / me / check
// =============================================================
// Dedicated surface for role/permission management, backed by the platform
// `/:projectKey/rbac/*` endpoints (DynamicRbacService) — which add idempotent
// create-by-name/key, diff-based setRolePermissions (no lock-out window),
// cascade deletes, and authoritative permission resolution. Prefer this over
// raw `vibex.entities.Role/Permission/RolePermission` for management. Reuses the
// `/entities`-stripped base (same parent as `functions`) so paths resolve to
// `.../v1/<projectKey>/rbac/*`; the Bearer (end-user vibex.auth token) is
// attached automatically. Management mutations require an admin caller.
function createRbac(http) {
  const unwrap = (res) => {
    if (res && typeof res === "object" && res.code && res.code !== 200) {
      throw new Error(res.message || "RBAC request failed");
    }
    return res && typeof res === "object" && "data" in res ? res.data : res;
  };

  const req = (path, method = "GET", body, query) => {
    const init = { method };
    if (query) init.query = query;
    if (body !== undefined && method !== "GET" && method !== "HEAD") {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    return http.request(`rbac/${path}`, init).then(unwrap);
  };

  const enc = (v) => encodeURIComponent(String(v));

  // Wildcard permission match, mirroring the backend (`*`, `resource:*`, exact).
  const matches = (granted, required) => {
    if (!granted) return false;
    if (granted === "*") return true;
    if (granted === required) return true;
    if (granted.endsWith(":*")) {
      return String(required).startsWith(granted.slice(0, -1));
    }
    return false;
  };

  // Cache the caller's own grants so hasPermission() doesn't round-trip per gate.
  let mePromise = null;
  const me = (opts = {}) => {
    if (opts.refresh) mePromise = null;
    if (!mePromise) {
      mePromise = req("me").catch((e) => {
        mePromise = null;
        throw e;
      });
    }
    return mePromise;
  };

  return {
    // roles
    listRoles: () => req("roles"),
    createRole: (body) => req("roles", "POST", body),
    updateRole: (id, body) => req(`roles/${enc(id)}`, "PUT", body),
    deleteRole: (id) => req(`roles/${enc(id)}`, "DELETE"),
    // Returns a flat ARRAY of the role's permission KEYS (string[]) — kept for
    // display + the legacy key-based editor. (Endpoint responds
    // `{ roleId, role, permissions, permissionIds }`; we unwrap to `permissions`.)
    getRolePermissions: (roleId) =>
      req(`roles/${enc(roleId)}/permissions`).then((r) =>
        Array.isArray(r) ? r : (r && r.permissions) || []
      ),
    // Returns a flat ARRAY of the role's permission IDS (string[]) — the
    // AUTHORITATIVE set. Use this to pre-check the role editor BY ID (like the
    // console FE): `ids.map(String).includes(String(permission.id))`.
    getRolePermissionIds: (roleId) =>
      req(`roles/${enc(roleId)}/permissions`).then((r) =>
        Array.isArray(r) ? [] : (r && r.permissionIds) || []
      ),
    // Save a role's permissions BY ID (console-style). Accepts permission IDS
    // (preferred, authoritative) or keys — the backend resolves each ref and
    // stores the map keyed by permissionId.
    setRolePermissions: (roleId, permissionIds) =>
      req(`roles/${enc(roleId)}/permissions`, "PUT", {
        permissionIds: permissionIds || [],
      }),
    // permissions
    listPermissions: () => req("permissions"),
    createPermission: (body) => req("permissions", "POST", body),
    updatePermission: (id, body) => req(`permissions/${enc(id)}`, "PUT", body),
    deletePermission: (id) => req(`permissions/${enc(id)}`, "DELETE"),
    // users — a user may hold MANY roles (many-to-many via UserRole)
    assignRoles: (userId, roleNames) =>
      req(`users/${enc(userId)}/roles`, "PUT", { roles: roleNames || [] }),
    // back-compat single-role assign (replaces the user's roles with [roleName])
    assignRole: (userId, roleName) =>
      req(`users/${enc(userId)}/role`, "POST", { role: roleName }),
    // menus
    menus: () => req("menus"),
    menusFlat: () => req("menus/flat"),
    createMenu: (body) => req("menus", "POST", body),
    updateMenu: (id, body) => req(`menus/${enc(id)}`, "PUT", body),
    deleteMenu: (id) => req(`menus/${enc(id)}`, "DELETE"),
    // current user
    me,
    myMenus: () => req("me/menus"),
    check: (permission, mode = "any") =>
      req(
        "check",
        "POST",
        Array.isArray(permission)
          ? { permissions: permission, mode }
          : { permission }
      ),
    // idempotent bootstrap (admin)
    seed: (body) => req("seed", "POST", body || {}),
    // client-side convenience: cached me() + local wildcard eval (UX gating only;
    // enforce real access in edge functions via check()).
    hasPermission: async (key, opts = {}) => {
      const info = await me(opts);
      if (info && info.isAdmin) return true;
      const perms = (info && info.permissions) || [];
      return perms.some((g) => matches(g, key));
    },
    refresh: () => {
      mePromise = null;
    },
  };
}

// =============================================================
// Root createClient
// =============================================================
// Renew an expired session with the stored refresh token (the server answers
// a new access token and a new refresh token). true when renewed; false when
// there is no refresh token or the server refused it (401); 'unreachable' when
// the server could not be asked (no answer, a 5xx, an answer without a token),
// which says nothing about the session and must not end it.
async function refreshAppSession(http) {
  let refreshToken = null;
  try {
    refreshToken = localStorage.getItem('refresh_token');
  } catch {
    return false;
  }
  if (!refreshToken) return false;
  let res;
  try {
    res = await http.request('auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-vibex-refresh': '1' },
      body: JSON.stringify({ refreshToken }),
    });
  } catch (err) {
    return err?.status === 401 ? false : 'unreachable';
  }
  if (res === undefined) return 'unreachable';
  const data = res?.data?.data || res?.data || res;
  if (!data?.token) return 'unreachable';
  http.setToken(data.token, true);
  if (data.refreshToken) localStorage.setItem('refresh_token', data.refreshToken);
  // Same event as the app's own refreshSession(): code holding the old token
  // (e.g. AIFlow clients) picks up the new one.
  try {
    window.dispatchEvent(
      new CustomEvent('vibex:session-refreshed', { detail: { token: data.token } })
    );
  } catch {
    // no window (SSR)
  }
  return true;
}

// One session renewal at a time for the whole page: every call that fails with
// 401 at once waits for the same refresh, then retries.
let sessionRenewal = null;

function readStoredToken() {
  try {
    return localStorage.getItem('access_token');
  } catch {
    return null;
  }
}

// `renew(failedToken)` → true when the session is valid again (retry the call),
// false when it is over, 'unreachable' when the server could not be asked.
function createSessionRenewer(http) {
  return async (failedToken) => {
    // Another call or tab renewed it already: retry with that token.
    const before = readStoredToken();
    if (before && before !== failedToken) return true;
    if (!sessionRenewal) {
      sessionRenewal = refreshAppSession(http)
        .catch(() => 'unreachable')
        .finally(() => {
          sessionRenewal = null;
        });
    }
    const outcome = await sessionRenewal;
    if (outcome === true) return true;
    // This tab's renewal lost a race with another tab's: use the token it stored.
    const after = readStoredToken();
    if (after && after !== failedToken) return true;
    return outcome;
  };
}

// ================== app backend (v2.0 Fullstack apps) ==================
// `vibex.api` calls the app's OWN backend: `/api/...` on the same origin — the
// backend pod behind the preview host, or the app's Worker once published.
// Same token and 401 handling as the rest of the SDK. Errors carry the
// backend's `{ code, message, details, requestId }`; 5xx answers are also
// announced as a `vibex:api-error` window event (the preview forwards them to
// auto-fix).
function createApi(cfg, refreshSession) {
  const fetchImpl =
    cfg.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  const base = String(cfg.apiBaseUrl ?? '/api').replace(/\/+$/, '');

  const readToken = () => {
    try {
      return localStorage.getItem('access_token') || cfg.token || null;
    } catch {
      return cfg.token || null;
    }
  };
  const clearSession = () => {
    try {
      localStorage.removeItem('access_token');
      localStorage.removeItem('refresh_token');
      localStorage.removeItem('user');
    } catch {
      // storage unavailable
    }
  };

  function buildUrl(path, query) {
    const p = String(path ?? '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith('//')) {
      throw new Error('vibex.api takes a path such as "/orders", not a URL');
    }
    let url = base + (p.startsWith('/') ? p : `/${p}`);
    if (query && typeof query === 'object') {
      const qs = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        if (Array.isArray(value)) value.forEach((v) => qs.append(key, String(v)));
        else qs.append(key, String(value));
      }
      const s = qs.toString();
      if (s) url += (url.includes('?') ? '&' : '?') + s;
    }
    return url;
  }

  function apiError(fields) {
    const err = new Error(fields.message || 'Request failed');
    err.name = 'vibexApiError';
    Object.assign(err, fields);
    return err;
  }

  function report(err) {
    if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
    try {
      window.dispatchEvent(
        new CustomEvent('vibex:api-error', {
          detail: {
            status: err.status,
            code: err.code,
            message: err.message,
            method: err.method,
            path: err.path,
            requestId: err.requestId,
            stack: err.serverStack || err.details?.stack,
          },
        }),
      );
    } catch {
      // reporting must never break the call
    }
  }

  let refreshing = null;

  async function request(method, path, { body, query, headers, signal, retried = false } = {}) {
    if (!fetchImpl) throw new Error('fetch is not available');
    const token = readToken();
    const h = { Accept: 'application/json', ...(headers || {}) };
    let payload;
    if (body !== undefined) {
      const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
      const isBlob = typeof Blob !== 'undefined' && body instanceof Blob;
      if (isForm || isBlob) {
        payload = body;
      } else {
        payload = JSON.stringify(body);
        h['Content-Type'] = 'application/json';
      }
    }
    if (token) h.Authorization = `Bearer ${token}`;

    const url = buildUrl(path, query); // throws on a URL: not a network error
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: h,
        body: payload,
        signal,
        credentials: 'same-origin',
      });
    } catch (cause) {
      if (cause?.name === 'AbortError') throw cause;
      throw apiError({ status: 0, code: 'NETWORK_ERROR', message: 'Could not reach the server', method, path });
    }
    if (res.status === 204) return undefined;

    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // not JSON: keep the text
    }
    if (res.ok) return data;

    const err = apiError({
      status: res.status,
      code: data?.code ?? null,
      message: data?.message || res.statusText || `HTTP ${res.status}`,
      details: data?.details ?? null,
      requestId: data?.requestId ?? null,
      // Outside production the core adds the server stack to a 5xx body.
      serverStack: typeof data?.stack === 'string' ? data.stack : null,
      method,
      path,
    });
    if (res.status === 401 && token) {
      // An expired access token is renewed once with the refresh token,
      // then the call is retried; concurrent calls share one renewal.
      if (!retried && typeof refreshSession === 'function') {
        if (!refreshing) {
          refreshing = Promise.resolve()
            .then(refreshSession)
            .catch(() => 'unreachable')
            .finally(() => {
              refreshing = null;
            });
        }
        const outcome = await refreshing;
        if (outcome === true) {
          return request(method, path, { body, query, headers, signal, retried: true });
        }
        if (outcome === 'unreachable') {
          // Another call or tab may have stored a new token meanwhile: use it.
          const renewedElsewhere = readToken();
          if (renewedElsewhere && renewedElsewhere !== token) {
            return request(method, path, { body, query, headers, signal, retried: true });
          }
          // The renewal could not reach the server: keep the session and
          // report a temporary failure, as the rest of the SDK does.
          throw apiError({
            status: 0,
            code: 'SESSION_RENEWAL_UNAVAILABLE',
            message: 'Could not renew the session. Check the connection and try again.',
            method,
            path,
          });
        }
      }
      // Another tab may have renewed the session meanwhile (a refresh token
      // works once, so this tab's renewal lost): retry with its token.
      const current = readToken();
      if (!retried && current && current !== token) {
        return request(method, path, { body, query, headers, signal, retried: true });
      }
      // The session ended (expired, logged out elsewhere): same as the rest of the SDK.
      clearSession();
      redirectToLogin({ reloadIfSamePage: false });
    }
    // 5xx, or a route that does not exist (frontend and backend out of step).
    if (res.status >= 500 || err.code === 'ROUTE_NOT_FOUND') report(err);
    throw err;
  }

  return {
    request,
    get: (path, options) => request('GET', path, options),
    post: (path, body, options) => request('POST', path, { ...options, body }),
    put: (path, body, options) => request('PUT', path, { ...options, body }),
    patch: (path, body, options) => request('PATCH', path, { ...options, body }),
    delete: (path, options) => request('DELETE', path, options),
  };
}

// ================== push notifications ==================
// `vibex.push`: notifications that reach this browser while the app is closed.
// The platform sends them (a trigger's `push` action) to users of the app;
// public/_push/sw.js shows them. This part asks for the permission, registers
// the browser for the signed-in user and keeps that right: on every sign-in and
// sign-out, once a day, and when the platform's key changes.
//
//   await vibex.push.state()    'on' | 'off' | 'denied' | 'preview' | 'install' | 'unsupported'
//   await vibex.push.enable()   asks for the permission: call it first thing in a click → new state
//   await vibex.push.disable()  → new state
//   await vibex.push.ready()    the worker's registration, to show a notification from the page
//                               itself (`registration.showNotification`), or null
//
// 'preview': the editor's preview; it works once the app is published.
// 'install': iPhone / iPad: it works after the user adds the app to the Home Screen.
// A `vibex:push-change` window event follows every change.
const PUSH_WORKER = "/_push/sw.js";
const PUSH_SCOPE = "/_push/";
// '0' once the user switched notifications off; a granted permission counts as on otherwise.
const PUSH_SWITCH_KEY = "notify:enabled";
// What the server was last told: { user, endpoint, at }.
const PUSH_SAVED_KEY = "vibex:push";
const PUSH_SAVED_MS = 24 * 60 * 60 * 1000;

function pushStorage(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // storage unavailable
  }
  return null;
}

// The signed-in user's id, from the token the calls are made with.
function signedInUserId() {
  try {
    const claims = localStorage.getItem("access_token").split(".")[1];
    const { userId } = JSON.parse(atob(claims.replace(/-/g, "+").replace(/_/g, "/")));
    return userId ? String(userId) : null;
  } catch {
    return null;
  }
}

const isAppleTouch = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  // An iPad says it is a Mac.
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const isPhoneOrTablet = () =>
  isAppleTouch() || /Android/.test(navigator.userAgent) || !!navigator.userAgentData?.mobile;

// Safari has web push from iOS 16.4 on, and only for a site opened from the Home Screen.
function needsHomeScreen() {
  if (!isAppleTouch() || navigator.standalone) return false;
  const versions = [/Version\/(\d+)\.(\d+)/, / OS (\d+)_(\d+)/]
    .map((pattern) => navigator.userAgent.match(pattern))
    .filter(Boolean)
    .map(([, major, minor]) => Number(major) + Number(minor) / 100);
  return Math.max(0, ...versions) >= 16.04;
}

const pushKeyOf = (subscription) => {
  const key = subscription.options?.applicationServerKey;
  if (!key) return null;
  return btoa(String.fromCharCode(...new Uint8Array(key)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

const settledWithin = (promise, ms) =>
  Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);

let pushStarted = false;

function createPush(http) {
  const canPush = () =>
    typeof window !== "undefined" &&
    "Notification" in window &&
    "PushManager" in window &&
    "serviceWorker" in navigator;
  // A framed page cannot ask, and the preview's address is not the app's.
  const isPreview = () => window.self !== window.top || import.meta.env.DEV;
  let workerMissing = false;

  const stateNow = () => {
    if (typeof window === "undefined") return "unsupported";
    if (isPreview()) return "preview";
    if (!canPush() || workerMissing) return needsHomeScreen() ? "install" : "unsupported";
    const { permission } = window.Notification;
    if (permission === "denied") return "denied";
    return permission === "granted" && pushStorage(PUSH_SWITCH_KEY) !== "0" ? "on" : "off";
  };

  const changed = () => {
    const state = stateNow();
    window.dispatchEvent(new CustomEvent("vibex:push-change", { detail: { state } }));
    return state;
  };

  // One change at a time: a sign-out must not run into a registration under way.
  let last = Promise.resolve();
  const inTurn = (task) => {
    last = last.then(task).catch((err) => {
      console.warn("[vibexClient SDK] push:", err?.message || err);
    });
    return last;
  };

  const call = async (action, body) => {
    const res = await http.request(`integrations/Core/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      background: true,
    });
    if (res === undefined) throw new Error("no answer from the server");
    return res?.data?.data ?? res?.data ?? res;
  };

  /** The push worker, registered on first use; null where it cannot run. */
  const ready = async () => {
    if (!canPush() || isPreview() || workerMissing) return null;
    try {
      const registration = await navigator.serviceWorker.register(PUSH_WORKER, { scope: PUSH_SCOPE });
      const starting = registration.active ? null : registration.installing || registration.waiting;
      if (starting) {
        await new Promise((resolve) => {
          starting.addEventListener("statechange", () => {
            if (["activated", "redundant"].includes(starting.state)) resolve();
          });
        });
      }
      return registration;
    } catch (err) {
      console.warn("[vibexClient SDK] push worker:", err?.message || err);
      workerMissing = true;
      return null;
    }
  };

  // By scope: a browser answers with the worker at "/" when this one is not there,
  // and that one's subscription is not ours to touch.
  const subscriptionHere = async () => {
    const registration = await navigator.serviceWorker.getRegistration(PUSH_SCOPE);
    if (!registration?.scope.endsWith(PUSH_SCOPE)) return null;
    return registration.pushManager.getSubscription();
  };

  /** Stop the pushes to this browser. Without an answer from the server they still stop here. */
  const release = async () => {
    pushStorage(PUSH_SAVED_KEY, null);
    const subscription = await subscriptionHere();
    if (!subscription) return;
    await Promise.allSettled([
      call("PushUnsubscribe", { endpoint: subscription.endpoint }),
      subscription.unsubscribe(),
    ]);
  };

  /** Register this browser for the signed-in user, or release it when it should not get pushes. */
  const sync = async (force) => {
    const user = signedInUserId();
    if (stateNow() !== "on" || !user) return release();

    const registration = await ready();
    if (!registration) return;
    let subscription = await registration.pushManager.getSubscription();
    let saved = null;
    try {
      saved = JSON.parse(pushStorage(PUSH_SAVED_KEY));
    } catch {
      // unreadable: tell the server again
    }
    const known =
      saved?.user === user &&
      saved.endpoint === (subscription?.endpoint ?? null) &&
      Date.now() - saved.at < PUSH_SAVED_MS;
    if (known && !force) return;

    try {
      const { publicKey } = await call("PushKey", {});
      // Null while the platform has web push off.
      if (publicKey) {
        const key = subscription && pushKeyOf(subscription);
        if (key && key !== publicKey) {
          await subscription.unsubscribe();
          subscription = null;
        }
        subscription ??= await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: publicKey,
        });
        await call("PushSubscribe", subscription.toJSON());
      }
    } catch (err) {
      // No answer, a rate limit, a server error: tried again on the next page. An answer that
      // stays the same (a platform or a push service without web push): tomorrow, as below.
      const final = err?.status >= 400 && err.status < 500 && ![401, 429].includes(err.status);
      if (!final) throw err;
      console.warn("[vibexClient SDK] push not available:", err.message);
    }
    pushStorage(
      PUSH_SAVED_KEY,
      JSON.stringify({ user, endpoint: subscription?.endpoint ?? null, at: Date.now() })
    );
    // Browsers look for a new worker by themselves only when a push arrives.
    registration.update().catch(() => {});
  };

  /** Soon, not now: called while the app starts and right after a sign-in. */
  let timer;
  const check = () => {
    if (!canPush() || isPreview()) return;
    clearTimeout(timer);
    timer = setTimeout(() => inTurn(() => sync(false)), 1500);
  };

  if (!pushStarted && canPush() && !isPreview()) {
    pushStarted = true;
    // Phones and tablets can show a notification of the page itself only through a worker.
    if (isPhoneOrTablet()) setTimeout(ready, 1500);
    check();
    navigator.permissions
      ?.query({ name: "notifications" })
      .then((status) => {
        status.onchange = () => {
          changed();
          check();
        };
      })
      .catch(() => {});
  }

  return {
    check,
    signOut: () => (canPush() && !isPreview() ? settledWithin(inTurn(release), 3000) : undefined),
    api: {
      state: async () => stateNow(),
      enable: async () => {
        if (!["on", "off", "denied"].includes(stateNow())) return stateNow();
        // First of all: Safari and Firefox do not ask once the click is over.
        const permission = await window.Notification.requestPermission();
        if (permission === "granted") {
          pushStorage(PUSH_SWITCH_KEY, "1");
          await settledWithin(inTurn(() => sync(true)), 10000);
        }
        return changed();
      },
      disable: async () => {
        pushStorage(PUSH_SWITCH_KEY, "0");
        if (canPush() && !isPreview()) await settledWithin(inTurn(release), 5000);
        return changed();
      },
      ready,
    },
  };
}

export function createClient(config) {
  if (!config?.serverUrl) throw new Error("serverUrl is required");

  // Shared by the clients that carry the app user's token: a 401 there renews
  // the session once (refresh token) and retries before signing out.
  const session = {};
  // A visitor's guest token (see createGuest), shared the same way.
  const guestHooks = {};
  const http = createHttp({ ...config, _session: session, _guest: guestHooks });
  const httpFunctions = createHttp({
    ...config,
    serverUrl: config.serverUrl.replace(/\/entities\/?$/, ""),
    _session: session,
    _guest: guestHooks,
  });
  session.renew = createSessionRenewer(http);
  const guest = createGuest(httpFunctions);
  guestHooks.cached = guest.cached;
  guestHooks.getToken = guest.getToken;
  const push = createPush(http);
  session.onSignedIn = push.check;

  let authServerUrl = config.serverUrl;
  if (authServerUrl.includes('/entities')) {
    authServerUrl = authServerUrl.replace(/\/entities\/?$/, ''); // remove /entities
    authServerUrl = authServerUrl.replace(/\/v1\/[^/]+$/, '/v1/api/modules'); // replace /v1/{projectKey} with /v1/api/modules
  } else {
    // fallback
    authServerUrl = authServerUrl.replace(/\/entities\/?$/, '') + '/api/modules';
  }

  const httpAuth = createHttp({
    ...config,
    serverUrl: authServerUrl,
  });

  const client = {
    entities: createEntities(http),
    integrations: createIntegrations(http),
    functions: createFunctions(httpFunctions),
    rbac: createRbac(httpFunctions),
    // Visitors who are not signed in: `vibex.guest.getToken()` for code that
    // calls the platform's paid features itself (AIFlow: pass it as the
    // client's `guestToken`), `vibex.guest.fetch` as a drop-in fetch.
    guest,
    api: createApi(config, () => refreshAppSession(http)),
    auth: createAuth(http, {
      ...config,
      authServerUrl: config.authServerUrl || authServerUrl,
      _push: push,
    }),
    // Notifications of this browser, also while the app is closed (see createPush).
    push: push.api,
    setToken: (t) => {
      http.setToken(t, true);
      httpAuth.setToken(t, true);
      httpFunctions.setToken(t, true);
    },
    getConfig: () => ({ serverUrl: config.serverUrl, appId: config.appId, authServerUrl }),
  };

  // dynamic modules
  return new Proxy(client, {
    get(target, prop) {
      if (prop in target) return target[prop];

      const dyn = createDynamicModule(prop, http);
      target[prop] = dyn;
      return dyn;
    },
  });
}
