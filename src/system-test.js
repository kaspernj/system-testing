// @ts-check

import {digg} from "diggerize"
import Server from "scoundrel-remote-eval/build/server/index.js"
import ServerWebSocket from "scoundrel-remote-eval/build/server/connections/web-socket/index.js"
import SystemTestCommunicator from "./system-test-communicator.js"
import SystemTestHttpServer from "./system-test-http-server.js"
import {wait, waitFor} from "awaitery"
import timeout from "awaitery/build/timeout.js"
import {ensureError} from "typanic"
import {WebSocketServer} from "ws"
import {WebElement} from "selenium-webdriver"
import Browser from "./browser.js"
import {isAppiumNativeAppDriverConfig} from "./drivers/appium-driver.js"

/**
 * @typedef {object} FirstVisibleTestIDArgs
 * @property {number} [timeout] Override timeout for lookup.
 * @property {boolean} [useBaseSelector] Whether to scope by the base selector.
 */

const CLIENT_WEBSOCKET_CONNECT_TIMEOUT_MS = 30000
const CLIENT_WEBSOCKET_SERVER_LISTEN_TIMEOUT_MS = 15000
const DEFAULT_INITIAL_ROOT_VISIT_TIMEOUT_MS = 60000
const INITIAL_ROOT_VISIT_RETRY_DELAY_MS = 100
// Bounds each initial root visit attempt so a single hung navigation (for example a
// renderer-communication timeout on a loaded host) cannot consume the whole
// initialRootVisitTimeout budget and leave no room for a retry.
const INITIAL_ROOT_VISIT_ATTEMPT_PAGE_LOAD_TIMEOUT_MS = 20000
// The startup readiness assertions run against a freshly loaded renderer. On heavily loaded
// hosts chromedriver can stall waiting for the renderer to answer these first lookups even
// though the navigation itself succeeded — the same load class the initial root visit above
// retries for. The lookups are idempotent, so one stalled readiness pass recycles the
// browser session and retries the assertions on a fresh browser instead of failing the run.
const WEB_STARTUP_READINESS_ATTEMPTS = 2
const NATIVE_CLIENT_WEBSOCKET_CONNECT_TIMEOUT_MS = 120000
const NOTIFICATION_MESSAGE_SELECTOR = "[data-testid='notification-message']"
const NOTIFICATION_MESSAGE_TIMEOUT_MS = 5000
// Flash notifications auto-dismiss within a few seconds and the stack re-renders as it
// changes, so a message can leave the DOM between a one-shot element snapshot and the
// per-element work that follows it (visibility check, text read, click). A stale element
// reference in that window is an expected state for these helpers, not a failure: the
// snapshot is re-taken on a fresh pass after a short settle so the re-render completes.
const NOTIFICATION_STALE_PASS_LIMIT = 3
const NOTIFICATION_STALE_SETTLE_MS = 50
// Healthy-box budget for the per-example teardown command. It is the floor, not the ceiling:
// the driver adapter scales it to the responsiveness this session actually shows.
const TEARDOWN_COMMAND_TIMEOUT_MS = 10_000

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isStaleElementReferenceError(error) {
  return error instanceof Error && (
    error.constructor.name === "StaleElementReferenceError"
    || error.message.toLowerCase().includes("stale element reference")
  )
}

/**
 * Whether a web startup readiness failure is the renderer-stall class that a fresh browser
 * session can recover from (a lookup deadline while chromedriver waits on an unresponsive
 * renderer), as opposed to a settled negative result such as a genuinely absent element.
 * @param {unknown} error
 * @returns {boolean}
 */
function isRetryableWebStartupReadinessError(error) {
  let current = error
  while (current instanceof Error) {
    if (current.constructor.name === "ElementLookupDeadlineError") return true
    if (current.message.toLowerCase().includes("timed out receiving message from renderer")) return true
    current = current.cause
  }
  return false
}

/**
 * Compares two routes as the app would see them: same path and hash, and the same query params
 * whatever order they were written in.
 * @param {URL} left
 * @param {URL} right
 * @returns {boolean}
 */
function sameRoute(left, right) {
  if (left.pathname !== right.pathname || left.hash !== right.hash) return false

  const leftParams = [...left.searchParams.entries()].sort()
  const rightParams = [...right.searchParams.entries()].sort()

  if (leftParams.length !== rightParams.length) return false

  return leftParams.every(([key, value], index) => rightParams[index][0] === key && rightParams[index][1] === value)
}

/**
 * Whether a system test runs against a native app rather than a web/dist browser.
 * True for `SYSTEM_TEST_HOST=native` and for native Appium app sessions regardless of host.
 * @param {SystemTestDriverConfig} [driver]
 * @returns {boolean}
 */
export function isNativeAppSession(driver) {
  return process.env.SYSTEM_TEST_HOST === "native" || isAppiumNativeAppDriverConfig(driver)
}

/**
 * @param {{driver?: SystemTestDriverConfig}} [args]
 * @returns {number}
 */
export function defaultClientWebSocketConnectTimeout({driver} = {}) {
  return isNativeAppSession(driver) ? NATIVE_CLIENT_WEBSOCKET_CONNECT_TIMEOUT_MS : CLIENT_WEBSOCKET_CONNECT_TIMEOUT_MS
}

/**
 * @typedef {object} SystemTestArgs
 * @property {string} [host] Hostname for the app server.
 * @property {number} [port] Port for the app server.
 * @property {string} [httpHost] Hostname for the static HTTP server.
 * @property {number} [httpPort] Port for the static HTTP server.
 * @property {string} [httpConnectHost] Hostname used by the driver to reach the HTTP server.
 * @property {boolean} [debug] Enable debug logging.
 * @property {(error: any) => boolean} [errorFilter] Filter for browser errors (return false to ignore).
 * @property {boolean} [failOnBrowserError] Throw registered browser errors from finder/interact helpers.
 * @property {boolean} [failOnConsoleError] Treat browser console.error calls as registered browser errors.
 * @property {(message: string) => void} [onWarning] Callback for retry/fallback warnings from verified helpers. Defaults to `console.warn`.
 * @property {number} [clientWsPort] Port for the browser-command WebSocket server.
 * @property {number} [clientWsConnectTimeout] Timeout for the browser-command WebSocket client connection.
 * @property {number} [initialRootVisitTimeout] Timeout for retrying the first browser route visit.
 * @property {number} [scoundrelPort] Port for the Scoundrel WebSocket server.
 * @property {Record<string, any>} [urlArgs] Query params appended to the root path.
 * @property {SystemTestDriverConfig} [driver] Driver configuration.
 */
/**
 * @typedef {SystemTestArgs & {reinitializeAfterFailure?: boolean}} SystemTestRunArgs
 */
/**
 * @typedef {object} SystemTestDriverConfig
 * @property {"selenium"|"appium"} [type] Driver implementation to use.
 * @property {Record<string, any>} [options] Driver-specific options.
 */
/**
 * @typedef {object} FindArgs
 * @property {number} [timeout] Override timeout for lookup.
 * @property {boolean | null} [visible] Whether to require elements to be visible (`true`) or hidden (`false`). Use `null` to disable visibility filtering.
 * @property {"actions" | "human" | "js"} [method] Override the click path. `"actions"` uses the Selenium Actions API (real pointer move + click); `"human"` uses multiple pointer moves and pauses before clicking; `"js"` dispatches `element.click()` via `executeScript` inside the page's JS context and is for diagnostics only, not committed stabilization fixes.
 * @property {boolean} [checkInterception] Hit-test `actions`/`human` pointer clicks first and fail like `element.click()` when another element would receive the click, instead of silently clicking whatever is painted on top.
 * @property {number} [clickOffsetX] X offset for `actions`/`human` pointer clicks relative to the target element.
 * @property {number} [clickOffsetY] Y offset for `actions`/`human` pointer clicks relative to the target element.
 * @property {number} [humanStepDelay] Pause duration in ms between human pointer moves.
 * @property {number} [humanSteps] Number of intermediate pointer moves before the final click target.
 * @property {boolean} [scrollTo] Whether to scroll found elements into view before returning them.
 * @property {string[]} [scrollContainerTestIDs] Native test IDs that should be tried as scroll containers before falling back to viewport gestures.
 * @property {boolean} [useBaseSelector] Whether to scope by the base selector.
 */
/**
 * @typedef {FindArgs} InteractArgs
 */
/**
 * @typedef {object} WaitForNoSelectorArgs
 * @property {number} [timeout] Override timeout for waiting for the selector to disappear.
 * @property {boolean} [useBaseSelector] Whether to scope by the base selector.
 */
/**
 * @typedef {object} NotificationMessageArgs
 * @property {boolean} [dismiss] Whether to dismiss the notification after it appears.
 * @property {number} [timeout] Total timeout for finding and dismissing the notification.
 */

/**
 * @param {string} message
 * @returns {boolean}
 */
function shouldIgnoreChromePasswordFieldWarning(message) {
  return /(?:^|\s-\s)\[DOM\] Password field is not contained in a form:/i.test(message)
}

/** @type {Record<string, any>} */
const globalAny = globalThis

export default class SystemTest extends Browser {
  static rootPath = "/blank?systemTest=true"

  /** @type {SystemTestCommunicator | undefined} */
  communicator = undefined

  _started = false
  /** @type {Promise<void> | undefined} */
  _startPromise = undefined
  /** @type {Promise<void> | undefined} */
  _queuedStartPromise = undefined
  /** @type {Promise<void> | undefined} */
  _stopPromise = undefined
  /** @type {Promise<void> | undefined} */
  _reinitializePromise = undefined
  _clientWsPort = 1985
  _clientWsConnectTimeout = CLIENT_WEBSOCKET_CONNECT_TIMEOUT_MS
  _initialRootVisitTimeout = DEFAULT_INITIAL_ROOT_VISIT_TIMEOUT_MS
  _httpHost = "localhost"
  _httpPort = 1984
  _failOnBrowserError = true
  _failOnConsoleError = false
  /** @type {((error: any) => boolean) | undefined} */
  _errorFilter = undefined
  /** @type {Error[]} */
  _browserErrors = []
  /** @type {boolean} Whether the last example changed state the next example's reset would have to undo. */
  _exampleChangedState = false
  _scoundrelPort = 8090
  /** @type {number} */
  _ignoredScoundrelClientCount = 0
  /** @type {WebSocketServer | undefined} */
  scoundrelWss = undefined
  /** @type {WebSocketServer | undefined} */
  clientWss = undefined

  /**
   * Gets the current system test instance
   * @param {SystemTestArgs} [args]
   * @returns {SystemTest}
   */
  static current(args = {}) {
    if (!globalAny.systemTest) {
      globalAny.systemTest = new SystemTest(args)
    } else {
      globalAny.systemTest.applyArgs(args)
    }

    return globalAny.systemTest
  }

  /**
   * Applies mutable options to an already-running singleton SystemTest.
   * @param {Partial<SystemTestArgs>} args
   * @returns {void}
   */
  applyArgs(args = {}) {
    if ("debug" in args) this._debug = args.debug ?? false
    if ("errorFilter" in args) this._errorFilter = args.errorFilter
    if ("failOnBrowserError" in args) this._failOnBrowserError = args.failOnBrowserError ?? true
    if ("failOnConsoleError" in args) this._failOnConsoleError = args.failOnConsoleError ?? false
  }

  /** @returns {SystemTestCommunicator} */
  getCommunicator() {
    if (!this.communicator) {
      throw new Error("Communicator hasn't been initialized yet")
    }

    return this.communicator
  }

  /**
   * Extracts an error message if possible from the payload sent from the browser.
   * @param {{message?: string, value?: any[]} | Error} data
   * @returns {string | undefined}
   */
  extractErrorMessage(data) {
    if (data instanceof Error) return data.message
    if (typeof data === "object" && typeof data.message === "string") return data.message
    if (typeof data === "string") return data

    const firstValue = Array.isArray(data?.value) ? data.value[0] : undefined

    if (firstValue instanceof Error && typeof firstValue.message === "string") return firstValue.message
    if (typeof firstValue === "string") return firstValue

    return undefined
  }

  /**
   * Whether a browser error should be ignored based on built-in rules and an optional error filter.
   * @param {{message?: string, value?: any[]}} data
   * @returns {boolean}
   */
  shouldIgnoreError(data) {
    const message = this.extractErrorMessage(data)

    if (typeof message === "string") {
      if (message.includes("Minified React error #418")) return true
      if (message.includes("Minified React error #419")) return true
      if (shouldIgnoreChromePasswordFieldWarning(message)) return true
    }

    if (this._errorFilter && this._errorFilter(data) === false) {
      return true
    }

    return false
  }

  /**
   * Runs a system test
   * @overload
   * @param {function(SystemTest): Promise<void>} callback
   * @returns {Promise<void>}
   */
  /**
   * Runs a system test
   * @overload
   * @param {SystemTestRunArgs} args
   * @param {function(SystemTest): Promise<void>} callback
   * @returns {Promise<void>}
   */
  /**
   * Runs a system test
   * @param {SystemTestRunArgs | function(SystemTest): Promise<void>} [args]
   * @param {function(SystemTest): Promise<void>} [callback]
   * @returns {Promise<void>}
   */
  static async run(args, callback) {
    const resolvedCallback = typeof args === "function" ? args : callback
    const {reinitializeAfterFailure = true, ...systemTestArgs} = /** @type {SystemTestRunArgs} */ (typeof args === "function" ? {} : args || {})
    const systemTest = this.current(systemTestArgs)

    if (!resolvedCallback) {
      throw new Error("SystemTest.run requires a callback")
    }

    systemTest._browserErrors = []
    systemTest.resetSteps()
    systemTest.applyArgs({failOnBrowserError: true, failOnConsoleError: false, ...systemTestArgs})

    systemTest.debugLog("getRootPath")
    const rootPath = systemTest.getRootPath()

    await systemTest.resetSessionForRun(rootPath)

    systemTest.debugLog("Run started - send initialize")
    await systemTest.initializeBrowserContext()

    // Snapshot after the reset so the lifecycle's own cookie and navigation calls are not
    // counted as state this example changed.
    const stateChangeCountAtExampleStart = systemTest._stateChangeCount

    /** @type {unknown} */
    let runError = undefined
    /** @type {unknown} */
    let teardownError = undefined
    let runFailed = false
    let teardownFailed = false
    const secondaryErrors = []

    try {
      systemTest.debugLog("findByTestID blankText")
      await systemTest.findByTestID("blankText", {useBaseSelector: false})
      systemTest.debugLog("Found blankText")

      systemTest.debugLog("resolvedCallback")
      await resolvedCallback(systemTest)
      systemTest.debugLog("Run callback completed")
    } catch (error) {
      systemTest.debugLog(`Run error caught, taking screenshot: ${error instanceof Error ? error.message : error}`)
      runFailed = true
      runError = error
      try {
        await systemTest.takeScreenshot()
      } catch (screenshotError) {
        secondaryErrors.push(screenshotError)
      }
    } finally {
      systemTest.debugLog("Run finished - send teardown")
      const teardownWs = systemTest.getCommunicator().ws
      // WebSocket.CLOSING (2) and WebSocket.CLOSED (3) cannot recover, so skip teardown.
      // OPEN (1) sends immediately. CONNECTING (0) queues the command and flushes on
      // onOpen — the adaptive budget below covers the wait.
      const wsClosed = !teardownWs || teardownWs.readyState === 2 || teardownWs.readyState === 3

      if (wsClosed) {
        systemTest.debugLog("Skipping teardown — browser websocket is closed (likely by navigation/sign-out during the test)")
      } else {
        const teardownTimeout = systemTest.getDriverAdapter().adaptiveTimeout(TEARDOWN_COMMAND_TIMEOUT_MS)
        const teardownStartedAt = Date.now()

        try {
          await timeout({timeout: teardownTimeout, errorMessage: "Sending teardown to useSystemTest() timed out"}, async () => {
            await systemTest.getCommunicator().sendCommand({type: "teardown"})
          })

          // A teardown that answered is evidence of this session's browser-command
          // responsiveness, so the next example's budget covers what this one actually took.
          systemTest.getDriverAdapter().recordObservedLatency(Date.now() - teardownStartedAt)
        } catch (error) {
          teardownFailed = true
          teardownError = error
        }
      }

      systemTest._browserErrors = []
      systemTest.applyArgs({errorFilter: undefined, failOnBrowserError: true, failOnConsoleError: false})

      // A failed example leaves state the harness cannot account for, so the next example
      // always gets the full reset.
      systemTest._exampleChangedState = runFailed || systemTest._stateChangeCount > stateChangeCountAtExampleStart
    }

    if (!runFailed && !teardownFailed) return
    const primaryError = runFailed ? runError : teardownError
    if (runFailed && teardownFailed) secondaryErrors.push(teardownError)

    if (reinitializeAfterFailure && !systemTest.getDriverAdapter().isSessionUnusable()) {
      try {
        await systemTest.reinitialize()
      } catch (error) {
        secondaryErrors.push(error)
      }
    }

    if (secondaryErrors.length) {
      throw new AggregateError([primaryError, ...secondaryErrors], "System test failed with secondary lifecycle errors", {cause: primaryError})
    }
    throw primaryError
  }

  /**
   * Brings the reused session back to the state a run starts from, doing only what the session
   * actually needs. An example that changed nothing through the harness leaves nothing to undo,
   * so the two states the reset guarantees are read instead of rewritten: an empty cookie jar has
   * no cookie to delete, and a session still on the root route needs no in-app dismiss. An example
   * that did change state still gets the full wipe and re-navigation, and the reads also catch
   * changes the harness could not observe (page code and app-side hooks), so isolation is unchanged.
   * A native app session is never verified, only reset.
   * @param {string} rootPath
   * @returns {Promise<void>}
   */
  async resetSessionForRun(rootPath) {
    // UiAutomator2 exposes no cookie endpoint, so the read below answers 404 for a native app
    // session, and a native session has no document URL to compare either. Nothing there is
    // verifiable, so the full reset stays the only path for it.
    if (this._exampleChangedState || isNativeAppSession(this._driverConfig)) {
      this.debugLog("Resetting browser cookies before initialize")
      await this.deleteAllCookies()
      await this.resetToRootPathForRun(rootPath)

      return
    }

    this.debugLog("Previous example changed no session state - verifying the session instead of resetting it")

    const cookies = await this.getCookies()

    if (cookies.length > 0) {
      this.debugLog(`Cookie jar still holds ${cookies.length} cookie(s) written outside the harness - clearing`)
      await this.deleteAllCookies()
    } else {
      this.debugLog("Browser cookie jar is already empty")
    }

    if (await this.sessionIsAtRootPath(rootPath)) {
      this.debugLog(`Session is still at root path ${rootPath} - skipping re-navigation`)
      await this.ensureClientWebSocketForRun()

      return
    }

    await this.resetToRootPathForRun(rootPath)
  }

  /**
   * Whether the browser is still on the route the run would dismiss to. Native app sessions have
   * no document URL to compare, so they always take the full reset.
   * @param {string} rootPath
   * @returns {Promise<boolean>}
   */
  async sessionIsAtRootPath(rootPath) {
    if (isNativeAppSession(this._driverConfig)) return false

    const currentUrl = await this.getCurrentUrl()

    if (!currentUrl) return false

    return sameRoute(new URL(currentUrl), new URL(rootPath, this.currentUrl ?? "http://localhost"))
  }

  /**
   * Resets the app to the root test route before each run.
   * @param {string} rootPath
   * @returns {Promise<void>}
   */
  async resetToRootPathForRun(rootPath) {
    this.debugLog(`Visit rootPath with dismissTo: ${rootPath}`)
    await this.dismissTo(rootPath)
    this.debugLog(`Dismissed to root path ${rootPath}`)

    await this.ensureClientWebSocketForRun()
  }

  /**
   * Waits for the client WebSocket when the last navigation or sign-out closed it, because the
   * run's initialize command has no transport to flush through without it.
   * @returns {Promise<void>}
   */
  async ensureClientWebSocketForRun() {
    if (!this.ws || this.ws.readyState !== 1) {
      this.debugLog("WebSocket not connected, waiting for reconnection")
      this.ws = null
      this.getCommunicator().ws = null
      await this.waitForClientWebSocket()
      this.debugLog("Client websocket reconnected")
    }
  }

  /**
   * Visits a path. Connected browser contexts navigate in-app to preserve local state; unavailable web bridges reload through the driver.
   * @param {string} path
   * @param {import("./browser.js").BrowserNavigationArgs} [args]
   * @returns {Promise<void>}
   */
  async visit(path, args = {}) {
    if (isNativeAppSession(this._driverConfig)) {
      await super.visit(path, args)
      return
    }

    const commandWebSocket = this.communicator?.ws
    const canUseInAppNavigation = this.communicatorExists() && commandWebSocket?.readyState === 1

    if (canUseInAppNavigation) {
      await super.visit(this.buildSystemTestPath(path), args)
      return
    }

    await timeout(
      {timeout: this.getCommandTimeout(args.timeout), errorMessage: `timeout while visiting path: ${path}`},
      async () => {
        await this.visitPathWithDriverAndReconnect(path)
        await this.initializeBrowserContext()
      }
    )
  }

  /** @returns {Promise<void>} */
  async initializeBrowserContext() {
    await timeout({timeout: 10_000, errorMessage: "Sending initialize to useSystemTest() timed out"}, async () => {
      await this.getCommunicator().sendCommand({type: "initialize"})
    })
  }

  /**
   * Reloads a web route through the driver and waits for the browser command websocket.
   * @param {string} path
   * @returns {Promise<void>}
   */
  async visitPathWithDriverAndReconnect(path) {
    this.ignoreExistingScoundrelClients()
    this.ws = null
    this.getCommunicator().ws = null
    await this.driverVisit(this.buildSystemTestPath(path))
    this.debugLog(`Driver visited path ${path}`)
    await this.waitForClientWebSocket()
    this.debugLog("Client websocket reconnected after driver navigation")
  }

  /** @returns {void} */
  ignoreExistingScoundrelClients() {
    if (!this.server) {
      throw new Error("Scoundrel server is not started")
    }

    this._ignoredScoundrelClientCount = this.server.getClients().length
    this.debugLog(`Ignoring ${this._ignoredScoundrelClientCount} Scoundrel client(s) from previous browser contexts`)
  }

  /**
   * Creates a new SystemTest instance
   * @param {SystemTestArgs} [args]
   */
  constructor({clientWsPort = 1985, clientWsConnectTimeout, initialRootVisitTimeout = DEFAULT_INITIAL_ROOT_VISIT_TIMEOUT_MS, host = "localhost", port = 8081, httpHost = "localhost", httpPort = 1984, httpConnectHost, debug = false, errorFilter, failOnBrowserError = true, failOnConsoleError = false, onWarning, scoundrelPort = 8090, urlArgs, driver, ...restArgs} = {host: "localhost", port: 8081, httpHost: "localhost", httpPort: 1984, debug: false}) {
    super({debug, driver, onWarning})

    const restArgsKeys = Object.keys(restArgs)

    if (restArgsKeys.length > 0) {
      throw new Error(`Unknown arguments: ${restArgsKeys.join(", ")}`)
    }

    this._host = host
    this._port = port
    this._clientWsPort = clientWsPort
    this._clientWsConnectTimeout = clientWsConnectTimeout ?? defaultClientWebSocketConnectTimeout({driver})
    this._initialRootVisitTimeout = initialRootVisitTimeout
    this._httpHost = httpHost
    this._httpPort = httpPort
    this._httpConnectHost = httpConnectHost
    this._debug = debug
    this._errorFilter = errorFilter
    this._failOnBrowserError = failOnBrowserError
    this._failOnConsoleError = failOnConsoleError
    this._scoundrelPort = scoundrelPort
    this._urlArgs = urlArgs
    this._rootPath = this.buildRootPath()

    /** @type {Record<number, object>} */
    this._responses = {}

    this._sendCount = 0
    this.startScoundrel()
    this.communicator = new SystemTestCommunicator({onCommand: this.onCommandReceived})
    this.setCommunicator(this.communicator)
  }

  /**
   * Starts Scoundrel server which the browser connects to for remote evaluation in the browser
   * @returns {void}
   */
  startScoundrel() {
    if (this.scoundrelWss) throw new Error("Scoundrel server already started")

    this.scoundrelWss = new WebSocketServer({port: this._scoundrelPort})
    this.serverWebSocket = new ServerWebSocket(this.scoundrelWss)
    this.server = new Server(this.serverWebSocket)
  }

  /**
   * @returns {Promise<void>}
   */
  async stopScoundrel() {
    if (this.server?.close) {
      await timeout({timeout: this.getTimeouts(), errorMessage: "timeout while waiting for Scoundrel to stop"}, async () => await /** @type {NonNullable<typeof this.server>} */ (this.server).close())
    }
    await this.closeWebSocketServer(this.scoundrelWss, "Scoundrel WebSocket server")
    this.scoundrelWss = undefined
    this.serverWebSocket = undefined
    this.server = undefined
  }

  /**
   * Waits for the Scoundrel client (browser) to connect and returns it.
   * @param {number} [timeoutMs]
   * @returns {Promise<import("scoundrel-remote-eval/build/client/index.js").default>}
   */
  async getScoundrelClient(timeoutMs = 10000) {
    if (!this.server) {
      throw new Error("Scoundrel server is not started")
    }

    // Handing a test the page-code escape hatch means the harness can no longer prove the
    // example stayed read-only, so the next example gets the full reset.
    this.markStateChanged()

    this.debugLog("getScoundrelClient: waiting for browser Scoundrel initialization")
    await timeout({timeout: timeoutMs, errorMessage: "Timed out waiting for Scoundrel to initialize"}, async () => {
      await this.getCommunicator().sendCommand({type: "waitForScoundrel"})
    })
    this.debugLog("getScoundrelClient: browser reported Scoundrel initialized")

    /**
     * @param {any} client
     * @returns {boolean}
     */
    const isOpenClient = (client) => client?.backend?.ws?.readyState === 1

    const existingClients = this.server.getClients()
    const currentClients = existingClients.slice(this._ignoredScoundrelClientCount)
    const openExistingClients = currentClients.filter(isOpenClient)

    if (openExistingClients.length > 0) {
      this.debugLog(`getScoundrelClient: using existing open client (${openExistingClients.length} available)`)
      return openExistingClients[openExistingClients.length - 1]
    }
    this.debugLog(`getScoundrelClient: no open cached clients, waiting for new connection (cached total: ${existingClients.length}, ignored: ${this._ignoredScoundrelClientCount})`)

    if (!this.server.events?.on) {
      throw new Error("Scoundrel server events are unavailable")
    }

    /** @type {((client: any) => void) | undefined} */
    let onNewClient
    const cleanupListener = () => {
      if (onNewClient) {
        this.server?.events.off("newClient", onNewClient)
      }
    }

    try {
      return await timeout({timeout: timeoutMs, errorMessage: "Timed out waiting for Scoundrel client"}, async () => await new Promise((resolve) => {
        onNewClient = (/** @type {any} */ client) => {
          if (!isOpenClient(client)) return
          cleanupListener()
          this.debugLog("getScoundrelClient: received new open client")
          resolve(client)
        }

        this.server?.events.on("newClient", onNewClient)
      }))
    } finally {
      cleanupListener()
    }
  }

  /**
   * Finds all elements by CSS selector
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement[]>}
   */
  async all(selector, args = {}) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().all(selector, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Checks whether a CSS selector matches an element.
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<boolean>}
   */
  async exists(selector, args = {}) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().exists(selector, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Reads visible text from a CSS selector.
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<string>}
   */
  async text(selector, args = {}) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().text(selector, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Clicks an element that has children which fills out the element and would otherwise have caused a ElementClickInterceptedError
   * @param {string|import("selenium-webdriver").WebElement} elementOrIdentifier
   * @returns {Promise<void>}
   */
  /**
   * Clicks an element, allowing selector args when using a CSS selector.
   * @param {string|import("selenium-webdriver").WebElement} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {Promise<void>}
   */
  async click(elementOrIdentifier, args) {
    this.throwRegisteredBrowserError()
    await this.getDriverAdapter().click(elementOrIdentifier, args)
    this.throwRegisteredBrowserError()
  }

  /**
   * Finds a single element by CSS selector
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async find(selector, args = {}) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().find(selector, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Finds a single element by test ID
   * @param {string} testID
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findByTestID(testID, args) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().findByTestID(testID, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Finds the first visible element by test ID, allowing duplicate visible matches.
   * @param {string} testID
   * @param {FirstVisibleTestIDArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findFirstVisibleByTestID(testID, args = {}) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().findFirstVisibleByTestID(testID, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Checks whether an element with the given test ID is currently rendered.
   * @param {string} testID
   * @param {FindArgs} [args]
   * @returns {Promise<boolean>}
   */
  async hasTestID(testID, args) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().hasTestID(testID, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Finds a single element by CSS selector without waiting
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findNoWait(selector, args = {}) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().findNoWait(selector, args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Interacts with an element by calling a method on it with the given arguments.
   * Retrying on ElementNotInteractableError, ElementClickInterceptedError, or StaleElementReferenceError.
   * @param {import("selenium-webdriver").WebElement|string|{selector: string} & InteractArgs} elementOrIdentifier The element or a CSS selector to find the element.
   * @param {string} methodName The method name to call on the element.
   * @param {...any} args Arguments to pass to the method.
   * @returns {Promise<any>}
   */
  async interact(elementOrIdentifier, methodName, ...args) {
    this.throwRegisteredBrowserError()
    const result = await this.getDriverAdapter().interact(elementOrIdentifier, methodName, ...args)
    this.throwRegisteredBrowserError()

    return result
  }

  /**
   * Expects no element to be found by CSS selector
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<void>}
   */
  async expectNoElement(selector, args = {}) {
    let found = false

    try {
      await this.findNoWait(selector, args)
      found = true
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Element couldn't be found after ")) {
        // Ignore
      } else {
        throw error
      }
    }

    if (found) {
      throw new Error(`Expected not to find: ${selector}`)
    }
  }

  /**
   * @param {string} selector
   * @param {WaitForNoSelectorArgs} [args]
   * @returns {Promise<void>}
   */
  async waitForNoSelector(selector, args = {}) {
    this.throwRegisteredBrowserError()
    await this.getDriverAdapter().waitForNoSelector(selector, args)
    this.throwRegisteredBrowserError()
  }

  /**
   * Gets notification messages.
   *
   * A stale element reference means the snapshot raced a notification leaving the DOM, so the
   * snapshot is re-taken on a fresh pass. A read that still cannot settle throws instead of
   * fabricating an empty result, because callers treat an empty result as "no notification to
   * dismiss".
   * @returns {Promise<string[]>}
   */
  async notificationMessages() {
    /** @type {Error | null} */
    let lastStaleError = null

    for (let pass = 0; pass < NOTIFICATION_STALE_PASS_LIMIT; pass += 1) {
      try {
        const notificationMessageElements = await this.all(NOTIFICATION_MESSAGE_SELECTOR, {timeout: 0, useBaseSelector: false})
        const notificationMessageTexts = []

        for (const notificationMessageElement of notificationMessageElements) {
          const text = await notificationMessageElement.getText()

          notificationMessageTexts.push(text)
        }

        return notificationMessageTexts
      } catch (error) {
        if (!isStaleElementReferenceError(error)) throw error

        lastStaleError = /** @type {Error} */ (error)

        if (pass === NOTIFICATION_STALE_PASS_LIMIT - 1) break

        await wait(NOTIFICATION_STALE_SETTLE_MS)
      }
    }

    throw new Error(`Notification messages could not be read because the notification stack kept changing (stale element reference) after ${NOTIFICATION_STALE_PASS_LIMIT} attempts: ${lastStaleError?.message}`)
  }

  /**
   * Expects a notification message to appear and waits for it if necessary.
   * @param {string} expectedNotificationMessage
   * @param {NotificationMessageArgs} [args]
   * @returns {Promise<void>}
   */
  async expectNotificationMessage(expectedNotificationMessage, args = {}) {
    // A caller-supplied timeout always wins; only the default window adapts to the
    // measured responsiveness of this session (see LatencyCalibrator).
    const {dismiss = true, timeout: waitTimeout = this.getDriverAdapter().adaptiveTimeout(NOTIFICATION_MESSAGE_TIMEOUT_MS), ...restArgs} = args

    if (Object.keys(restArgs).length > 0) {
      throw new Error(`Unexpected args: ${Object.keys(restArgs).join(", ")}`)
    }

    if (waitTimeout <= 0) throw new Error("Notification message timeout must be greater than 0")

    /** @type {string[]} */
    const allDetectedNotificationMessages = []
    const startTime = Date.now()
    const getTimeLeft = () => Math.max(waitTimeout - (Date.now() - startTime), 0)
    /** @type {import("selenium-webdriver").WebElement | undefined} */
    let foundNotificationMessageElement
    /** @type {string | null | undefined} */
    let foundNotificationMessageCount
    const findExpectedNotification = async () => {
      const notificationMessageElements = await this.all(NOTIFICATION_MESSAGE_SELECTOR, {timeout: 0, useBaseSelector: false})

      for (const notificationMessageElement of notificationMessageElements) {
        const notificationMessage = (await this.getDriver().executeScript("return arguments[0].textContent;", notificationMessageElement))?.trim() || await notificationMessageElement.getText()

        if (!allDetectedNotificationMessages.includes(notificationMessage)) {
          allDetectedNotificationMessages.push(notificationMessage)
        }

        if (notificationMessage == expectedNotificationMessage) {
          foundNotificationMessageElement = notificationMessageElement
          foundNotificationMessageCount = await notificationMessageElement.getAttribute("data-count")
          return
        }
      }

      throw new Error(`Notification message ${expectedNotificationMessage} wasn't included in: ${allDetectedNotificationMessages.join(", ")}`)
    }

    const detectionErrorMessage = `timeout while finding notification: ${expectedNotificationMessage}`
    const detectionTimeout = getTimeLeft()
    let lastDetectionError

    if (detectionTimeout === 0) throw new Error(detectionErrorMessage)

    try {
      await this.getDriverAdapter().runCommandOperation({name: "notification-detection", timeout: detectionTimeout, errorMessage: detectionErrorMessage}, async () => {
        await waitFor({timeout: detectionTimeout}, async () => {
          // The executor also checks after Selenium resolves command parameters, so a
          // retained element cannot issue work after its owning assertion has ended.
          this.getDriver()
          lastDetectionError = undefined
          try {
            await findExpectedNotification()
          } catch (error) {
            lastDetectionError = error
            throw error
          }
        })
      })
    } catch (error) {
      if (!this.getDriverAdapter().isSessionUnusable() && lastDetectionError) throw lastDetectionError
      throw error
    }

    if (foundNotificationMessageElement && dismiss) {
      const dismissErrorMessage = `timeout while dismissing notification: ${expectedNotificationMessage}`
      const dismissTimeout = getTimeLeft()

      if (dismissTimeout === 0) throw new Error(dismissErrorMessage)

      await this.getDriverAdapter().runCommandOperation({name: "notification-dismissal", timeout: dismissTimeout, errorMessage: dismissErrorMessage}, async () => {
        const notification = new WebElement(this.getDriver(), /** @type {import("selenium-webdriver").WebElement} */ (foundNotificationMessageElement).getId())
        await this.interact(notification, "click")
      })

      if (!foundNotificationMessageCount) {
        throw new Error("Expected notification message to have a data-count")
      }

      const disappearanceTimeout = getTimeLeft()

      if (disappearanceTimeout === 0) throw new Error(`timeout while waiting for notification to disappear: ${expectedNotificationMessage}`)

      await this.getDriverAdapter().runCommandOperation({
        name: "notification-disappearance",
        timeout: disappearanceTimeout,
        // The finder already bounds and awaits implicit-timeout cleanup. Guard its
        // commands without racing away its primary error or cleanup settlement.
        callbackOwnsTimeout: true,
        errorMessage: `timeout while waiting for notification to disappear: ${expectedNotificationMessage}`
      }, async () => {
        await this.waitForNoSelector(`${NOTIFICATION_MESSAGE_SELECTOR}[data-count='${foundNotificationMessageCount}']`, {timeout: disappearanceTimeout, useBaseSelector: false})
      })
    }
  }

  /**
   * Expects a notification message to appear, then dismisses all current notification messages.
   * @param {string} expectedNotificationMessage
   * @param {object} [args]
   * @param {number} [args.timeout] Timeout for finding the expected notification before dismissing the current notification stack.
   * @returns {Promise<void>}
   */
  async expectAndDismissNotificationMessage(expectedNotificationMessage, args = {}) {
    const unexpectedArgs = Object.keys(args).filter((arg) => arg !== "timeout")

    if (unexpectedArgs.length > 0) throw new Error(`Unexpected args: ${unexpectedArgs.join(", ")}`)

    await this.expectNotificationMessage(expectedNotificationMessage, {...args, dismiss: false})
    await this.dismissNotificationMessages()
  }

  /**
   * Dismisses every current notification message and waits for the stack to disappear.
   *
   * A stale element reference means the snapshot raced a notification auto-dismissing, which is
   * a success state for this cleanup path: the snapshot is re-taken on a fresh pass. The
   * trailing waitForNoSelector remains the disappearance contract and reports loudly if a
   * notification actually persists.
   * @returns {Promise<void>}
   */
  async dismissNotificationMessages() {
    for (let pass = 0; pass < NOTIFICATION_STALE_PASS_LIMIT; pass += 1) {
      try {
        const notificationMessageElements = await this.all(NOTIFICATION_MESSAGE_SELECTOR, {timeout: 0, useBaseSelector: false})

        for (const notificationMessageElement of notificationMessageElements) {
          await this.interact(notificationMessageElement, "click")
        }

        break
      } catch (error) {
        if (!isStaleElementReferenceError(error)) throw error

        if (pass === NOTIFICATION_STALE_PASS_LIMIT - 1) break

        await wait(NOTIFICATION_STALE_SETTLE_MS)
      }
    }

    await this.waitForNoSelector(NOTIFICATION_MESSAGE_SELECTOR, {useBaseSelector: false})
  }

  /**
   * Indicates whether the system test has been started
   * @returns {boolean}
   */
  isStarted() { return this._started }

  /**
   * Starts the system test
   * @returns {Promise<void>}
   */
  start() {
    if (this._reinitializePromise) return this._reinitializePromise
    if (this._queuedStartPromise) return this._queuedStartPromise
    if (this._stopPromise) {
      const queuedStartPromise = this._stopPromise.then(
        () => {
          if (this._queuedStartPromise === queuedStartPromise) this._queuedStartPromise = undefined
          return this.start()
        },
        (error) => {
          if (this._queuedStartPromise === queuedStartPromise) this._queuedStartPromise = undefined
          throw error
        }
      )

      this._queuedStartPromise = queuedStartPromise
      return queuedStartPromise
    }
    if (this._started) return Promise.resolve()
    if (this._startPromise) return this._startPromise

    const startPromise = this.startInternal()

    this._startPromise = startPromise
    void startPromise.then(
      () => {
        if (this._startPromise === startPromise) this._startPromise = undefined
      },
      () => {
        if (this._startPromise === startPromise) this._startPromise = undefined
      }
    )

    return startPromise
  }

  /**
   * Performs an unguarded system test startup.
   * @returns {Promise<void>}
   */
  async startInternal() {
    this.debugLog("Start called")
    if (!this.scoundrelWss) {
      this._ignoredScoundrelClientCount = 0
      this.startScoundrel()
    }
    // Native Appium app sessions launch an installed app instead of a web page, so they follow the
    // native lifecycle (no dist HTTP server, no driver navigation, WebSocket started before the app)
    // even when SYSTEM_TEST_HOST is "dist".
    const isNativeApp = isNativeAppSession(this._driverConfig)

    if (isNativeApp) {
      this.currentUrl = "native://"
      this.debugLog("Using native app host")
    } else if (process.env.SYSTEM_TEST_HOST == "expo-dev-server") {
      this.currentUrl = `http://${this._host}:${this._port}`
      this.debugLog(`Using expo-dev-server at ${this.currentUrl}`)
    } else if (process.env.SYSTEM_TEST_HOST == "dist") {
      const connectHost = this._httpConnectHost ?? this._httpHost
      this.currentUrl = `http://${connectHost}:${this._httpPort}`

      this.debugLog(`Spawning HTTP server for dist on ${this._httpHost}:${this._httpPort}`)
      this.systemTestHttpServer = new SystemTestHttpServer({
        host: this._httpHost,
        port: this._httpPort,
        debug: this._debug,
        onError: this.onHttpServerError
      })

      this.debugLog("Starting HTTP server")
      await this.systemTestHttpServer.start()
      this.debugLog("Checking HTTP server health")
      await this.systemTestHttpServer.assertReachable({timeoutMs: this.getTimeouts()})
      this.debugLog("HTTP server started")
    } else {
      throw new Error("Please set SYSTEM_TEST_HOST to 'expo-dev-server', 'dist', or 'native'")
    }

    this.getDriverAdapter().setBaseUrl(this.currentUrl)

    // Start the client WebSocket server before the driver for native app sessions,
    // because the native app launches immediately on driver start and its
    // useSystemTestExpo hook connects to the WebSocket as soon as it renders.
    // If the server isn't listening yet, the connection fails with no retry.
    if (isNativeApp) {
      this.debugLog("Starting WebSocket server (before driver for native)")
      await this.startWebSocketServer()
      this.debugLog("WebSocket server started")
    }

    this.debugLog("Starting driver")
    await this.getDriverAdapter().start()
    this.debugLog("Driver started")

    await this.setTimeouts(10000)
    this.debugLog("Timeouts set on driver")

    if (!isNativeApp) {
      // Web socket server to communicate with browser
      this.debugLog("Starting WebSocket server")
      await this.startWebSocketServer()
      this.debugLog("WebSocket server started")
    }

    if (!isNativeApp) {
      // Visit the root page and wait for Expo to be loaded and the app to appear
      this.debugLog("Visiting root path")
      const rootPath = this.getRootPath()
      await this.visitInitialRootPath(rootPath)
      this.debugLog(`Visited root path ${rootPath}`)

      for (let readinessAttempt = 1; readinessAttempt <= WEB_STARTUP_READINESS_ATTEMPTS; readinessAttempt += 1) {
        try {
          await this.assertWebStartupReadiness()
          break
        } catch (error) {
          if (readinessAttempt >= WEB_STARTUP_READINESS_ATTEMPTS || !isRetryableWebStartupReadinessError(error)) {
            this.debugLog("Error while finding root/systemTestingComponent, taking screenshot")
            await this.throwStartupFailure(error)
          }

          // A lookup deadline against an unresponsive renderer also quarantines the session,
          // so the retry runs on a fresh browser instead of the stalled one.
          const stallMessage = error instanceof Error ? error.message : String(error)
          this.warn(`System test startup readiness stalled (${stallMessage}); recycling the browser session and retrying`)
          await this.recycleStalledBrowserSession()
        }
      }
    } else {
      try {
        this.debugLog("Finding systemTestingComponent for native app")
        await this.findByTestID("systemTestingComponent", {useBaseSelector: false, timeout: 30000, visible: null})
        this.debugLog("Found systemTestingComponent for native app")
      } catch (error) {
        this.debugLog("Error while finding native systemTestingComponent, taking screenshot")
        await this.throwStartupFailure(error)
      }
    }

    // Wait for client to connect
    this.debugLog("Waiting for client WebSocket connection (opening)")
    this.debugLog(`WS state: ${this.ws?.readyState ?? "none"}`)
    this.debugLog("waitForClientWebSocket")
    await this.waitForClientWebSocket()
    this.debugLog("Client WebSocket connected")

    this._started = true
    this.debugLog("Marked system test as started")
    if (!isNativeApp) {
      this.debugLog("Setting base selector to focused systemTestingComponent")
      this.setBaseSelector("[data-testid='systemTestingComponent'][data-focussed='true']")
      this.debugLog("Base selector set")
    }
    this.debugLog("Start completed")
  }

  /**
   * @param {unknown} error Original startup failure.
   * @returns {Promise<never>}
   */
  async throwStartupFailure(error) {
    const errors = [error]
    try {
      await this.takeScreenshot()
      this.debugLog("Screenshot captured after startup lookup failure")
    } catch (screenshotError) {
      errors.push(screenshotError)
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "System test startup failed with a secondary screenshot error", {cause: error})
    }
    throw error
  }

  /**
   * Asserts the web startup readiness: the app root renders and the focused system
   * testing component checks in.
   * @returns {Promise<void>}
   */
  async assertWebStartupReadiness() {
    this.debugLog("Finding root element body > #root")
    await this.getDriverAdapter().runCommandOperation({
      name: "startup-root", timeout: this.getTimeouts(), errorMessage: "timeout while finding startup root", callbackOwnsTimeout: true
    }, async () => await this.find("body > #root", {useBaseSelector: false}))
    this.debugLog("Found root element body > #root")

    this.debugLog("Finding systemTestingComponent")
    await this.getDriverAdapter().runCommandOperation({
      name: "startup-component", timeout: 30000, errorMessage: "timeout while finding startup component", callbackOwnsTimeout: true
    }, async () => await this.findByTestID("systemTestingComponent", {useBaseSelector: false, timeout: 30000, visible: true}))
    this.debugLog("Found systemTestingComponent")
    this.debugLog("Found root and systemTestingComponent")
  }

  /**
   * Stops a stalled browser session and starts a replacement for another startup readiness
   * attempt. The client WebSocket server stays up; the replacement session loads the root
   * path again and reconnects to it on its own.
   * @returns {Promise<void>}
   */
  async recycleStalledBrowserSession() {
    try {
      await this.getDriverAdapter().stop()
    } catch (error) {
      this.warn(`Stalled browser session did not stop cleanly: ${error instanceof Error ? error.message : String(error)}`)
    }

    const currentUrl = this.currentUrl
    if (!currentUrl) throw new Error("Cannot recycle the browser session before the startup URL is resolved")

    this.driverAdapter = this.createDriver(this._driverConfig)
    this.getDriverAdapter().setBaseUrl(currentUrl)
    this.debugLog("Starting replacement driver after a stalled startup readiness lookup")
    await this.getDriverAdapter().start()
    await this.setTimeouts(10000)

    this.debugLog("Visiting root path on the replacement driver")
    const rootPath = this.getRootPath()
    await this.visitInitialRootPath(rootPath)
    this.debugLog(`Visited root path ${rootPath} on the replacement driver`)
  }

  /**
   * Waits for the browser driver to reach the root route after startup.
   * @param {string} rootPath Initial app route.
   * @returns {Promise<void>}
   */
  async visitInitialRootPath(rootPath) {
    const deadline = Date.now() + this._initialRootVisitTimeout

    while (true) {
      try {
        await this.getDriverAdapter().withPageLoadTimeout(
          Math.min(INITIAL_ROOT_VISIT_ATTEMPT_PAGE_LOAD_TIMEOUT_MS, this._initialRootVisitTimeout),
          async () => await this.driverVisit(rootPath)
        )
        return
      } catch (error) {
        const visitError = ensureError(error, "initial root path visit error")
        const message = visitError.message
        const retryableNetworkError = message.includes("net::ERR_ADDRESS_UNREACHABLE") || message.includes("net::ERR_CONNECTION_REFUSED")
        // Chromedriver can report a renderer-communication timeout for the very first
        // navigation when the host is under heavy load (for example concurrent emulator
        // builds). The initial visit is idempotent, so retry within the same budget.
        const retryableRendererTimeout = message.includes("Timed out receiving message from renderer")

        if ((!retryableNetworkError && !retryableRendererTimeout) || Date.now() >= deadline) {
          throw visitError
        }

        if (retryableRendererTimeout) {
          this.warn(`Initial root path visit timed out waiting for the browser renderer (${message}); retrying`)
        } else {
          this.debugLog(`Initial root path visit waiting for driver network readiness: ${message}`)
        }

        await wait(Math.min(INITIAL_ROOT_VISIT_RETRY_DELAY_MS, Math.max(0, deadline - Date.now())))
      }
    }
  }

  /**
   * @returns {string}
   */
  getRootPath() {
    return this._rootPath ?? SystemTest.rootPath
  }

  /**
   * @param {string} rootPath
   * @returns {void}
   */
  setRootPath(rootPath) {
    this._rootPath = rootPath
  }

  /**
   * @returns {string}
   */
  buildRootPath() {
    const rootPath = this.buildSystemTestPath(SystemTest.rootPath)

    this.debugLog(`buildRootPath rootPath: ${rootPath}`)

    return rootPath
  }

  /**
   * Adds system-test query params to a path that will reload the web app.
   * @param {string} path
   * @returns {string}
   */
  buildSystemTestPath(path) {
    const isAbsoluteUrl = /^[a-z]+:\/\//i.test(path)
    const url = new URL(path, "http://localhost")
    const setParam = (/** @type {string} */ key, /** @type {any} */ value) => {
      if (value === undefined || value === null) return
      url.searchParams.set(key, String(value))
    }
    const appendParam = (/** @type {string} */ key, /** @type {any} */ value) => {
      if (value === undefined || value === null) return
      url.searchParams.append(key, String(value))
    }

    if (this._urlArgs) {
      if (this._urlArgs instanceof URLSearchParams) {
        for (const [key, value] of this._urlArgs) {
          setParam(key, value)
        }
      } else {
        for (const [key, value] of Object.entries(this._urlArgs)) {
          setParam(key, value)
        }
      }
    }

    if (!url.searchParams.has("systemTest")) {
      appendParam("systemTest", "true")
    }

    if (!url.searchParams.has("systemTestClientWsPort") && this._clientWsPort !== 1985) {
      appendParam("systemTestClientWsPort", this._clientWsPort)
    }

    if (!url.searchParams.has("systemTestScoundrelPort") && this._scoundrelPort !== 8090) {
      appendParam("systemTestScoundrelPort", this._scoundrelPort)
    }

    if (isAbsoluteUrl) return url.href

    return `${url.pathname}${url.search}${url.hash}`
  }

  /**
   * Waits for the client web socket to connect
   * @returns {Promise<void>}
   */
  async waitForClientWebSocket() {
    try {
      await timeout({timeout: this._clientWsConnectTimeout, errorMessage: "timeout while waiting for client WebSocket connection"}, () => new Promise((resolve, reject) => {
        if (this.ws) {
          resolve(undefined)
          return
        }

        this.waitForClientWebSocketPromiseReject = reject
        this.waitForClientWebSocketPromiseResolve = resolve
      }))
    } catch (error) {
      delete this.waitForClientWebSocketPromiseReject
      delete this.waitForClientWebSocketPromiseResolve
      throw error
    }
  }

  /**
   * Starts the web socket server and waits for it to be ready.
   * @returns {Promise<void>}
   */
  async startWebSocketServer() {
    const clientWss = new WebSocketServer({port: this._clientWsPort})

    this.clientWss = clientWss

    // Bind failures (for example EADDRINUSE from a leftover process holding the port)
    // emit "error" rather than "listening". Reject on it and bound the wait so startup
    // fails fast with a specific message instead of hanging until the suite timeout.
    await timeout(
      {timeout: CLIENT_WEBSOCKET_SERVER_LISTEN_TIMEOUT_MS, errorMessage: `timeout while starting client WebSocket server on port ${this._clientWsPort}`},
      () => new Promise((resolve, reject) => {
        const onListening = () => {
          clientWss.off("error", onError)
          resolve(undefined)
        }
        const onError = (/** @type {unknown} */ error) => {
          clientWss.off("listening", onListening)
          reject(error instanceof Error ? error : new Error(`client WebSocket server failed to start on port ${this._clientWsPort}: ${error}`))
        }

        clientWss.once("listening", onListening)
        clientWss.once("error", onError)
      })
    )

    this.clientWss.on("connection", this.onWebSocketConnection)
    this.clientWss.on("close", this.onWebSocketClose)
    this.clientWss.on("error", (error) => {
      this.debugError(error)

      if (this.waitForClientWebSocketPromiseReject) {
        this.waitForClientWebSocketPromiseReject(error instanceof Error ? error : new Error(String(error)))
        delete this.waitForClientWebSocketPromiseReject
        delete this.waitForClientWebSocketPromiseResolve
      }
    })
  }

  /**
   * Sets the on command callback
   * @param {function({type: string, data: Record<string, any>}): Promise<void>} callback
   * @returns {void}
   */
  onCommand(callback) {
    this._onCommandCallback = callback
  }

  /**
   * Handles a command received from the browser
   * @param {{data: Record<string, any>}} args
   * @returns {Promise<any>}
   */
  onCommandReceived = async ({data}) => {
    const type = data.type
    let result

    if (type == "console.error") {
      const showMessage = !this.shouldIgnoreError(data)

      if (showMessage) {
        console.error("Browser error", ...data.value)
        if (this._failOnConsoleError) {
          this.registerBrowserError(data)
        }
      }
    } else if (type == "console.log") {
      console.log("Browser log", ...data.value)
    } else if (type == "error" || data.type == "unhandledrejection") {
      this.handleError(data)
    } else if (this._onCommandCallback) {
      result = await this._onCommandCallback({data, type})
    } else {
      console.error(`onWebSocketClientMessage unknown data (type ${type})`, data)
    }

    return result
  }

  /**
   * Handles a new web socket connection
   * @param {WebSocket} ws
   * @returns {Promise<void>}
   */
  onWebSocketConnection = async (ws) => {
    this.ws = ws
    this.getCommunicator().ws = ws
    this.getCommunicator().onOpen()

    // @ts-expect-error
    this.ws.on("error", digg(this, "communicator", "onError"))

    // @ts-expect-error
    this.ws.on("message", digg(this, "communicator", "onMessage"))

    if (this.waitForClientWebSocketPromiseResolve) {
      this.waitForClientWebSocketPromiseResolve(undefined)
      delete this.waitForClientWebSocketPromiseResolve
      delete this.waitForClientWebSocketPromiseReject
    }
  }

  /** @returns {void} */
  onWebSocketClose = () => {
    this.ws = null
    this.getCommunicator().ws = null

    if (this.waitForClientWebSocketPromiseReject) {
      this.waitForClientWebSocketPromiseReject(new Error("Client websocket closed before connecting"))
      delete this.waitForClientWebSocketPromiseReject
      delete this.waitForClientWebSocketPromiseResolve
    }
  }

  /**
   * Handles an error reported from the browser
   * @param {Record<string, any>} data
   * @returns {void}
   */
  handleError(data) {
    if (this.shouldIgnoreError(data)) return

    const error = this.registerBrowserError(data)

    console.error(error)
  }

  /**
   * Registers an error reported from the browser.
   * @param {Record<string, any>} data Error payload.
   * @returns {Error} Registered error.
   */
  registerBrowserError(data) {
    const error = new Error(`Browser error: ${this.extractErrorMessage(data)}`)

    if (data.backtrace) {
      error.stack = `${error.message}\n${data.backtrace}\n\n${error.stack}`
    }

    this._browserErrors.push(error)

    return error
  }

  /**
   * Throws the first registered browser error when fail-fast is enabled.
   * @returns {void}
   */
  throwRegisteredBrowserError() {
    if (!this._failOnBrowserError) return

    const browserError = this._browserErrors[0]

    if (browserError) throw browserError
  }

  /**
   * Stops the system test
   * @returns {Promise<void>}
   */
  stop() {
    if (this._reinitializePromise) return this._reinitializePromise.then(() => this.stop())
    if (this._stopPromise) return this._stopPromise

    const startPromise = this._startPromise
    const stopPromise = (async () => {
      this._started = false

      if (startPromise) {
        try {
          await startPromise
        } catch {
          // Startup failure does not remove resources that were already created.
        }
      }

      await this.stopInternal()
      this._started = false
    })()

    this._stopPromise = stopPromise
    void stopPromise.then(
      () => {
        if (this._stopPromise === stopPromise) this._stopPromise = undefined
      },
      () => {
        if (this._stopPromise === stopPromise) this._stopPromise = undefined
      }
    )

    return stopPromise
  }

  /**
   * Performs an unguarded system test teardown.
   * @returns {Promise<void>}
   */
  async stopInternal() {
    await this.stopScoundrel()
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    await this.closeWebSocketServer(this.clientWss, "client WebSocket server")
    if (this.driverAdapter) {
      await this.driverAdapter.stop()
    }
    if (this.systemTestHttpServer) {
      const httpServer = this.systemTestHttpServer
      await timeout({timeout: this.getTimeouts(), errorMessage: "timeout while closing HTTP server"}, async () => await httpServer.close())
    }
  }

  /**
   * Fully tears down and restarts the system test instance.
   * @returns {Promise<void>}
   */
  reinitialize() {
    if (this._reinitializePromise) return this._reinitializePromise

    const startPromise = this._startPromise
    const stopPromise = this._stopPromise
    const reinitializePromise = (async () => {
      if (stopPromise) {
        await stopPromise
      } else {
        if (startPromise) {
          try {
            await startPromise
          } catch {
            // Startup failure does not remove resources that were already created.
          }
        }

        await this.stopInternal()
      }

      this._started = false
      this._baseSelector = undefined
      this.currentUrl = undefined
      this.driver = undefined
      this.driverAdapter = this.createDriver(this._driverConfig)
      this.ws = null
      this.clientWss = undefined
      this.scoundrelWss = undefined
      this.server = undefined
      this.serverWebSocket = undefined
      this._ignoredScoundrelClientCount = 0
      this.systemTestHttpServer = undefined
      this._httpServerError = undefined
      this.waitForClientWebSocketPromiseReject = undefined
      this.waitForClientWebSocketPromiseResolve = undefined
      this.communicator = new SystemTestCommunicator({onCommand: this.onCommandReceived})
      this.setCommunicator(this.communicator)

      this.startScoundrel()
      await this.startInternal()
    })()

    this._reinitializePromise = reinitializePromise
    void reinitializePromise.then(
      () => {
        if (this._reinitializePromise === reinitializePromise) this._reinitializePromise = undefined
      },
      () => {
        if (this._reinitializePromise === reinitializePromise) this._reinitializePromise = undefined
      }
    )

    return reinitializePromise
  }

  /**
   * @param {WebSocketServer | undefined} wss
   * @param {string} [label]
   * @returns {Promise<void>}
   */
  async closeWebSocketServer(wss, label = "WebSocket server") {
    if (!wss) return

    await timeout({timeout: this.getTimeouts(), errorMessage: `timeout while closing ${label}`}, async () => await new Promise((resolve, reject) => {
      let settled = false
      const terminateClient = (/** @type {any} */ client) => {
        try {
          client.terminate()
        } catch {
          // Ignore termination errors
        }
      }
      const settle = (/** @type {(value: any) => void} */ callback, /** @type {any} */ arg) => {
        if (settled) return
        settled = true
        callback(arg)
      }

      wss.once("close", () => settle(resolve, undefined))
      wss.once("error", (error) => settle(reject, error))
      if (wss.clients && wss.clients.size > 0) {
        wss.clients.forEach(terminateClient)
      }
      wss.close((error) => {
        if (error) settle(reject, error)
        else settle(resolve, undefined)
      })
    }))
  }
}
