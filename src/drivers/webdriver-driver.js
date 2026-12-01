import {AsyncLocalStorage} from "node:async_hooks"
import {randomUUID} from "node:crypto"
import WebDriverCommandOperation from "./webdriver-command-operation.js"
import LatencyCalibrator from "./latency-calibrator.js"
import {By, error as SeleniumError} from "selenium-webdriver"
import logging from "selenium-webdriver/lib/logging.js"
import {wait, waitFor} from "awaitery"
import timeout from "awaitery/build/timeout.js"
import {testIdSelector} from "../test-id-selector.js"

/**
 * @typedef {object} FirstVisibleTestIDArgs
 * @property {number} [timeout] Override timeout for lookup.
 * @property {boolean} [useBaseSelector] Whether to scope by the base selector.
 */

// Bounds page navigation so a stalled load fails fast instead of waiting Selenium's
// default 300s (longer than the system-test startup budget, which would otherwise
// surface as an opaque suite timeout).
const DEFAULT_PAGE_LOAD_TIMEOUT_MS = 60000
const IMPLICIT_TIMEOUT_RESTORE_ERROR_MESSAGE = "timeout while restoring the implicit wait timeout"
// End polling before the public deadline so the serialized restore command is queued
// before a caller can issue its next WebDriver command.
const IMPLICIT_TIMEOUT_RESTORE_START_BUFFER_MS = 10

/**
 * @param {string} message
 * @param {unknown} cause
 * @returns {Error & {cause: unknown}}
 */
function errorWithCause(message, cause) {
  const error = /** @type {Error & {cause: unknown}} */ (new Error(message))
  error.cause = cause
  return error
}

/**
 * @param {unknown} element
 * @returns {element is import("selenium-webdriver").WebElement}
 */
function isWebDriverElement(element) {
  return Boolean(
    element &&
    typeof element === "object" &&
    "getId" in element &&
    typeof element.getId === "function"
  )
}

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
function getErrorName(error) {
  if (error instanceof Error) {
    return error.constructor.name
  }

  return undefined
}

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
function getRetryableInteractErrorName(error) {
  let currentError = error

  while (currentError) {
    const errorName = getErrorName(currentError)

    if (errorName === "ElementNotInteractableError" || errorName === "ElementClickInterceptedError" || errorName === "StaleElementReferenceError") {
      return errorName
    }

    if (!(currentError instanceof Error) || !("cause" in currentError)) {
      return undefined
    }

    currentError = currentError.cause
  }

  return undefined
}

/**
 * @param {{level: {name: string}, message: string}} entry
 * @param {string} message
 * @returns {boolean}
 */
function shouldIgnoreBrowserLogEntry(entry, message) {
  return entry.level.name === "DEBUG" &&
    /(?:^|\s-\s)\[DOM\] Password field is not contained in a form:/i.test(message)
}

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

class ElementNotFoundError extends Error { }
class ElementDisappearanceDeadlineError extends SeleniumError.TimeoutError { }
class ElementLookupDeadlineError extends SeleniumError.TimeoutError { }

// Named like Selenium's own error so the shared retry/rethrow handling in `click`/`interact`
// treats pointer-action obstruction failures exactly like `element.click()` interception errors.
class ElementClickInterceptedError extends Error { }

const {WebDriverError} = SeleniumError

/**
 * @param {Record<string, any> | undefined} args
 * @param {string} key
 * @returns {boolean}
 */
function hasOwnArg(args, key) {
  return Boolean(args && Object.prototype.hasOwnProperty.call(args, key))
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isElementNotFoundError(error) {
  let currentError = error

  while (currentError) {
    if (currentError instanceof ElementNotFoundError) return true

    if (!(currentError instanceof Error) || !("cause" in currentError)) {
      return false
    }

    currentError = currentError.cause
  }

  return false
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isElementLookupTimeoutError(error) {
  let currentError = error

  while (currentError) {
    if (currentError instanceof SeleniumError.TimeoutError) return true

    if (!(currentError instanceof Error) || !("cause" in currentError)) {
      return false
    }

    currentError = currentError.cause
  }

  return false
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isElementUnavailableForScrollError(error) {
  return isElementNotFoundError(error) || isElementLookupTimeoutError(error)
}

/**
 * Base driver using selenium-webdriver sessions.
 */
export default class WebDriverDriver {
  /**
   * @param {object} args
   * @param {import("../browser.js").default} args.browser
   * @param {Record<string, any>} [args.options]
   */
  constructor({browser, options = {}}) {
    this.browser = browser
    this.options = options
    this.baseUrl = undefined
    this.webDriver = undefined
    this._driverTimeouts = 5000
    this._implicitTimeoutChangeId = 0
    /** @type {Error | undefined} */
    this._sessionUnusableError = undefined
    this._timeouts = 5000
    /** @type {Promise<void> | undefined} */
    this.stopPromise = undefined
    this.sessionCorrelation = randomUUID()
    /** @type {AsyncLocalStorage<WebDriverCommandOperation>} */
    this.commandOperationStorage = new AsyncLocalStorage()
    this.latencyCalibrator = new LatencyCalibrator()
    /**
     * Process-exit handlers installed while a WebDriver session is alive.
     * Retained so `stop()` can deregister them before removing the
     * WebDriver reference.
     * @type {{sigint: () => void, sigterm: () => void, beforeExit: () => void} | null}
     */
    this._exitHandlers = null
  }

  /**
   * @param {string} baseUrl
   * @returns {void}
   */
  setBaseUrl(baseUrl) {
    this.baseUrl = baseUrl
  }

  /** @returns {string} */
  getBaseUrl() {
    if (!this.baseUrl) {
      throw new Error("Driver base URL has not been set")
    }

    return this.baseUrl
  }

  /** @returns {number} */
  getTimeouts() { return this._timeouts }

  /**
   * Scales a base deadline budget to the measured responsiveness of this session. On a
   * healthy runner the budget is returned unchanged; under load it grows to cover recent
   * operation latency, bounded by the calibrator ceiling. See {@link LatencyCalibrator}.
   * @param {number} baseMs Healthy-box base budget.
   * @returns {number}
   */
  adaptiveTimeout(baseMs) { return this.latencyCalibrator.adaptive(baseMs) }

  /**
   * Adds a completed non-WebDriver round trip (a browser-command response over the client
   * WebSocket) to the same responsiveness estimate the lookup budgets use, so a budget adapts
   * to the class of work it guards instead of only to element lookups. Only operations that
   * settled are recorded, never deadline expiries.
   * @param {number} elapsedMs
   * @returns {void}
   */
  recordObservedLatency(elapsedMs) { this.latencyCalibrator.record(elapsedMs) }

  /**
   * @returns {import("selenium-webdriver").WebDriver}
   */
  getWebDriver() {
    if (!this.webDriver) throw new Error("Driver hasn't been initialized yet")
    this.assertSessionUsable()
    this.browser.throwIfHttpServerError()
    const operation = this.commandOperationStorage.getStore()
    if (operation) {
      operation.assertActive()
      return operation.webDriver
    }
    return this.webDriver
  }

  /**
   * @param {import("selenium-webdriver").WebDriver} webDriver
   * @returns {void}
   */
  setWebDriver(webDriver) {
    this._implicitTimeoutChangeId += 1
    this._sessionUnusableError = undefined
    this.sessionCorrelation = randomUUID()
    this.stopPromise = undefined
    this.webDriver = webDriver
    this.browser.driver = webDriver
  }

  /**
   * Prevents further commands from using a session with a non-cancellable mutation still pending.
   * @param {Error} error
   * @returns {void}
   */
  markSessionUnusable(error) {
    Object.assign(error, {terminalResource: {scope: "run", name: "webdriver-session"}})
    if (!this._sessionUnusableError) {
      this._sessionUnusableError = error
    }
  }

  /** @returns {boolean} */
  isSessionUnusable() { return Boolean(this._sessionUnusableError) }

  /** @returns {void} */
  assertSessionUsable() {
    if (this._sessionUnusableError) {
      throw errorWithCause(`WebDriver session is unusable: ${this._sessionUnusableError.message}`, this._sessionUnusableError)
    }
  }

  /**
   * @template T
   * @param {{name: string, timeout: number, errorMessage: string, callbackOwnsTimeout?: boolean}} args Operation budget.
   * @param {() => Promise<T>} callback Work owned by this deadline.
   * @returns {Promise<T>}
   */
  async runCommandOperation(args, callback) {
    const operation = new WebDriverCommandOperation({adapter: this, ...args})
    const startedAt = Date.now()
    let succeeded = false
    try {
      const result = await this.commandOperationStorage.run(operation, async () => await operation.run(callback))
      succeeded = true
      return result
    } finally {
      // Only an operation that waited and then settled measures responsiveness. A
      // deadline expiry is the failure we are trying to prevent, not a latency sample.
      if (succeeded) this.latencyCalibrator.record(Date.now() - startedAt)
    }
  }

  /**
   * Installs process-level handlers that terminate the WebDriver session
   * if the Node process exits without an explicit `stop()` call. Without
   * this, the chromedriver-spawned Chrome is orphaned to init (PPID=1)
   * when the test runner exits — each `npx velocious test` run that
   * skips explicit cleanup leaves a Chrome plus thousands of
   * `/tmp/org.chromium.Chromium.scoped_dir.*` behind. Driver subclass
   * `start()` implementations must call this after setting the
   * WebDriver on a fresh session; tests that stub `setWebDriver`
   * directly deliberately bypass it.
   * @returns {void}
   */
  installExitHandlers() {
    if (this._exitHandlers) return
    const sigint = () => { void this._onExitSignal("SIGINT") }
    const sigterm = () => { void this._onExitSignal("SIGTERM") }
    const beforeExit = () => { void this._onExitSignal("beforeExit") }
    process.once("SIGINT", sigint)
    process.once("SIGTERM", sigterm)
    process.once("beforeExit", beforeExit)
    this._exitHandlers = {sigint, sigterm, beforeExit}
  }

  /** @returns {void} */
  _removeExitHandlers() {
    const handlers = this._exitHandlers
    if (!handlers) return
    this._exitHandlers = null
    process.off("SIGINT", handlers.sigint)
    process.off("SIGTERM", handlers.sigterm)
    process.off("beforeExit", handlers.beforeExit)
  }

  /**
   * @param {"SIGINT" | "SIGTERM" | "beforeExit"} signal
   * @returns {Promise<void>}
   */
  async _onExitSignal(signal) {
    this._removeExitHandlers()
    try {
      await this.stop()
    } catch {
      // Best-effort — the process is going down anyway, and we'd rather
      // orphan a browser than throw from a signal handler.
    }
    // Preserve the conventional signal-exit status (128 + signal number)
    // so CI / wrapper scripts can still tell interrupted runs apart
    // from a clean pass. Plain `process.exit(0)` would misreport a
    // cancelled run as successful.
    if (signal === "SIGINT") process.exit(130)
    if (signal === "SIGTERM") process.exit(143)
  }

  /**
   * @returns {Promise<void>}
   */
  async start() {
    throw new Error("start() must be implemented by the driver")
  }

  /**
   * @returns {Promise<void>}
   */
  stop() {
    this.stopPromise ??= this.stopSession()
    return this.stopPromise
  }

  /** @returns {Promise<void>} */
  async stopSession() {
    this._removeExitHandlers()
    const webDriver = this.webDriver
    try {
      if (webDriver) {
        await timeout({timeout: this.getTimeouts(), errorMessage: "timeout while quitting WebDriver"}, async () => await webDriver.quit())
      }
    } finally {
      if (this.webDriver === webDriver) {
        this.webDriver = undefined
        this.browser.driver = undefined
      }
    }
  }

  /**
   * @param {number} newTimeout
   * @returns {Promise<void>}
   */
  async driverSetTimeouts(newTimeout) {
    this._implicitTimeoutChangeId += 1
    this._driverTimeouts = newTimeout

    /** @type {{implicit: number, pageLoad?: number}} */
    const timeouts = {implicit: newTimeout}
    const pageLoadTimeout = this.pageLoadTimeoutMs()

    if (pageLoadTimeout !== undefined) timeouts.pageLoad = pageLoadTimeout

    await this.getWebDriver().manage().setTimeouts(timeouts)
  }

  /**
   * Page-load timeout applied alongside the implicit wait, or `undefined` to omit it.
   * @returns {number | undefined}
   */
  pageLoadTimeoutMs() {
    return DEFAULT_PAGE_LOAD_TIMEOUT_MS
  }

  /**
   * Runs a callback with the driver page-load timeout temporarily lowered, restoring the
   * default afterwards. Used to bound individual navigation attempts that have their own
   * outer retry budget, so one hung navigation cannot consume the whole budget. Skipped
   * for sessions without a page-load timeout (native Appium contexts).
   * @template T
   * @param {number} pageLoadTimeoutMs
   * @param {() => Promise<T>} callback
   * @returns {Promise<T>}
   */
  async withPageLoadTimeout(pageLoadTimeoutMs, callback) {
    const defaultPageLoadTimeout = this.pageLoadTimeoutMs()

    if (defaultPageLoadTimeout === undefined) return await callback()

    await this.getWebDriver().manage().setTimeouts({pageLoad: pageLoadTimeoutMs})

    try {
      return await callback()
    } finally {
      await this.getWebDriver().manage().setTimeouts({pageLoad: defaultPageLoadTimeout})
    }
  }

  /**
   * Runs a callback with Selenium's implicit wait temporarily changed. Finder
   * methods do their own explicit polling, so leaving Selenium's implicit wait
   * enabled would make short lookup timeouts block for the global driver wait.
   * @template T
   * @param {number} implicitTimeout
   * @param {() => Promise<T>} callback
   * @param {() => void} [onRestoreStart]
   * @returns {Promise<T>}
   */
  async withTemporaryImplicitTimeout(implicitTimeout, callback, onRestoreStart) {
    const originalImplicitTimeout = this._driverTimeouts

    if (originalImplicitTimeout === implicitTimeout) return await callback()

    const webDriver = this.getWebDriver()
    const sessionCorrelation = this.sessionCorrelation
    const operation = this.commandOperationStorage.getStore()
    this._implicitTimeoutChangeId += 1
    const timeoutChangeId = this._implicitTimeoutChangeId

    await webDriver.manage().setTimeouts({implicit: implicitTimeout})

    /** @type {T | undefined} */
    let callbackResult
    let callbackError
    let callbackFailed = false

    try {
      callbackResult = await callback()
    } catch (error) {
      callbackFailed = true
      callbackError = error
    }

    if (this._implicitTimeoutChangeId === timeoutChangeId) {
      if (onRestoreStart) onRestoreStart()

      // Chromedriver serializes session commands, so once a renderer command has been
      // abandoned by a lookup deadline the restore would queue behind it forever. Bound
      // the bookkeeping and quarantine the owning session if that bound expires, while
      // preserving the callback's own outcome — success or failure — as decisive.
      try {
        const restoreArgs = {timeout: 1000, errorMessage: IMPLICIT_TIMEOUT_RESTORE_ERROR_MESSAGE}
        if (operation) {
          await operation.restoreImplicitTimeout(originalImplicitTimeout, timeoutChangeId, restoreArgs)
        } else {
          await timeout(restoreArgs, async () => await webDriver.manage().setTimeouts({implicit: originalImplicitTimeout}))
        }
      } catch (error) {
        if (error instanceof Error && error.message === IMPLICIT_TIMEOUT_RESTORE_ERROR_MESSAGE) {
          if (this._implicitTimeoutChangeId === timeoutChangeId && this.sessionCorrelation === sessionCorrelation) this.markSessionUnusable(error)
        } else {
          if (callbackFailed) throw callbackError

          throw error
        }
      }
    }

    if (callbackFailed) throw callbackError

    return /** @type {T} */ (callbackResult)
  }

  /**
   * @returns {Promise<void>}
   */
  async restoreTimeouts() {
    if (!this.getTimeouts()) {
      throw new Error("Timeouts haven't previously been set")
    }

    await this.driverSetTimeouts(this.getTimeouts())
  }

  /**
   * @param {number} newTimeout
   * @returns {Promise<void>}
   */
  async setTimeouts(newTimeout) {
    this._timeouts = newTimeout
    await this.restoreTimeouts()
  }

  /**
   * @param {string} selector
   * @returns {string}
   */
  getSelector(selector) {
    return this.browser.getSelector(selector)
  }

  /**
   * @param {string} path
   * @returns {Promise<void>}
   */
  async driverVisit(path) {
    const isAbsoluteUrl = /^[a-z]+:\/\//i.test(path)
    const url = isAbsoluteUrl ? path : `${this.getBaseUrl()}${path}`

    await this.getWebDriver().get(url)
  }

  /**
   * Deletes all cookies for the current browser session.
   * @returns {Promise<void>}
   */
  async deleteAllCookies() {
    await this.getWebDriver().manage().deleteAllCookies()
  }

  /** @returns {Promise<string>} */
  async getCurrentUrl() {
    try {
      return await this.getWebDriver().getCurrentUrl()
    } catch {
      return ""
    }
  }

  /** @returns {Promise<string>} */
  async getHTML() {
    return await this.getWebDriver().getPageSource()
  }

  /** @returns {Promise<string>} */
  async takeScreenshot() {
    return await this.getWebDriver().takeScreenshot()
  }

  /**
   * Gets browser logs
   * @returns {Promise<string[]>}
   */
  async getBrowserLogs() {
    let entries

    try {
      entries = await this.getWebDriver().manage().logs().get(logging.Type.BROWSER)
    } catch {
      return []
    }
    const browserLogs = []

    for (const entry of entries) {
      const messageMatch = entry.message.match(/^(.+) (\d+):(\d+) (.+)$/)
      let message

      if (messageMatch) {
        message = messageMatch[4]
      } else {
        message = entry.message
      }

      if (shouldIgnoreBrowserLogEntry(entry, message)) continue

      browserLogs.push(`${entry.level.name}: ${message}`)
    }

    return browserLogs
  }

  /**
   * Finds all elements by CSS selector
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement[]>}
   */
  async all(selector, args = {}) {
    const {scrollContainerTestIDs, scrollTo = false, visible = true, timeout: lookupTimeout, useBaseSelector = true, ...restArgs} = args
    void scrollContainerTestIDs
    const restArgsKeys = Object.keys(restArgs)
    let actualTimeout

    if (lookupTimeout === undefined) {
      actualTimeout = this.adaptiveTimeout(this._driverTimeouts)
    } else {
      actualTimeout = lookupTimeout
    }

    if (restArgsKeys.length > 0) throw new Error(`Unknown arguments: ${restArgsKeys.join(", ")}`)

    const actualSelector = useBaseSelector ? this.getSelector(selector) : selector
    const startTime = Date.now()
    const getTimeLeft = () => Math.max(actualTimeout - (Date.now() - startTime), 0)
    const getElements = async () => {
      const foundElements = await this.getWebDriver().findElements(By.css(actualSelector))

      if (visible !== true && visible !== false) {
        return foundElements
      }

      const filteredElements = []

      for (const element of foundElements) {
        const isDisplayed = await element.isDisplayed()

        if (visible && !isDisplayed) continue
        if (!visible && isDisplayed) continue

        filteredElements.push(element)
      }

      return filteredElements
    }
    /** @type {import("selenium-webdriver").WebElement[]} */
    let elements = []

    await this.withTemporaryImplicitTimeout(0, async () => {
      while (true) {
        const timeLeft = actualTimeout == 0 ? 0 : getTimeLeft()

        try {
          if (timeLeft == 0) {
            elements = await getElements()
          } else {
            // WebDriver.wait only evaluates its timeout when the condition promise settles,
            // so a findElements call to an unresponsive renderer would hang the lookup
            // forever. Race it against the same deadline so the lookup always settles.
            const errorMessage = `Timed out getting elements with selector: ${actualSelector}`
            let pollingActive = true

            try {
              await timeout({timeout: timeLeft, errorMessage}, async () => await this.getWebDriver().wait(async () => {
                // WebDriver.wait schedules its next poll after an empty result. The outer
                // deadline can settle first, so prevent that delayed callback from issuing
                // browser work after this lookup has begun restoring its implicit timeout.
                if (!pollingActive) return true

                elements = await getElements()

                return elements.length > 0
              }, timeLeft))
            } catch (error) {
              if (!(error instanceof Error) || error instanceof WebDriverError || error.message !== errorMessage) throw error

              throw new ElementLookupDeadlineError(`Wait timed out after ${timeLeft}ms`)
            } finally {
              pollingActive = false
            }
          }

          break
        } catch (error) {
          let isStaleElementError = false

          if (error instanceof SeleniumError.StaleElementReferenceError) {
            isStaleElementError = true
          } else if (error instanceof WebDriverError && error.message.toLowerCase().includes("stale element reference")) {
            isStaleElementError = true
          }

          if (error instanceof ElementLookupDeadlineError) {
            throw errorWithCause(`Couldn't get elements with selector: ${actualSelector}: ${error.message}`, error)
          }

          if (
            (error instanceof SeleniumError.TimeoutError || isStaleElementError)
            && getTimeLeft() > 0
          ) {
            continue
          }

          throw errorWithCause(`Couldn't get elements with selector: ${actualSelector}: ${error instanceof Error ? error.message : error}`, error)
        }
      }
    })

    if (actualTimeout > 0) this.latencyCalibrator.record(Date.now() - startTime)

    if (scrollTo) {
      for (const element of elements) {
        await this.scrollElementIntoView(element)
      }
    }

    return elements
  }

  /**
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<boolean>}
   */
  async exists(selector, args = {}) {
    try {
      return (await this.all(selector, args)).length > 0
    } catch (error) {
      if (isElementLookupTimeoutError(error)) return false

      throw error
    }
  }

  /**
   * Finds a single element by CSS selector
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async find(selector, args = {}) {
    const startTime = Date.now()
    /** @type {import("selenium-webdriver").WebElement[]} */
    let elements

    try {
      elements = await this.all(selector, args)
    } catch (error) {
      if (error instanceof Error) {
        throw errorWithCause(`${error.constructor.name} - ${error.message} (selector: ${this.getSelector(selector)})`, error)
      }

      throw errorWithCause(`${typeof error} - ${error} (selector: ${this.getSelector(selector)})`, error)
    }

    if (elements.length > 1) {
      throw new Error(`More than 1 elements (${elements.length}) was found by CSS: ${this.getSelector(selector)}`)
    }

    if (!elements[0]) {
      const elapsedSeconds = (Date.now() - startTime) / 1000
      throw new ElementNotFoundError(`Element couldn't be found after ${elapsedSeconds.toFixed(2)}s by CSS: ${this.getSelector(selector)}`)
    }

    return elements[0]
  }

  /**
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<string>}
   */
  async text(selector, args = {}) {
    return await (await this.find(selector, args)).getText()
  }

  /**
   * Finds a single element by test ID
   * @param {string} testID
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findByTestID(testID, args) {
    return await this.find(testIdSelector(testID), args)
  }

  /**
   * Finds the first visible element by test ID, allowing duplicate visible matches.
   * @param {string} testID
   * @param {FirstVisibleTestIDArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findFirstVisibleByTestID(testID, args = {}) {
    const restArgsKeys = Object.keys(args).filter((key) => key !== "timeout" && key !== "useBaseSelector")

    if (restArgsKeys.length > 0) throw new Error(`Unknown arguments: ${restArgsKeys.join(", ")}`)

    const startTime = Date.now()
    const selector = testIdSelector(testID)
    const elements = await this.all(selector, {...args, visible: true})

    if (!elements[0]) {
      const elapsedSeconds = (Date.now() - startTime) / 1000
      throw new ElementNotFoundError(`Element couldn't be found after ${elapsedSeconds.toFixed(2)}s by CSS: ${this.getSelector(selector)}`)
    }

    return elements[0]
  }

  /**
   * Finds native Android visible text or an accessibility label.
   * @param {string} expectedText Text to locate.
   * @param {FindArgs} [args] Optional lookup settings.
   * @returns {Promise<import("selenium-webdriver").WebElement>} Matching native element.
   */
  async findByNativeText(expectedText, args = {}) {
    void args
    throw new Error(`findByNativeText is only supported for native Appium sessions: ${expectedText}`)
  }

  /**
   * Waits until a test id contains expected visible text.
   * @param {string} testID Element test id to inspect.
   * @param {string} expectedText Fragment that must appear in the element text.
   * @param {FindArgs} [args] Optional timeout and lookup settings.
   * @returns {Promise<void>}
   */
  async waitForTestIDText(testID, expectedText, args = {}) {
    const {timeout: waitTimeout = this.getTimeouts(), ...findArgs} = args

    await waitFor({timeout: waitTimeout}, async () => {
      const element = await this.findByTestID(testID, {...findArgs, timeout: 0})
      const actualText = await element.getText()

      if (!actualText.includes(expectedText)) {
        throw new Error(`Timed out waiting for text ${expectedText}. Last text was ${actualText}`)
      }
    })
  }

  /**
   * Checks whether an element with the given test ID is currently rendered.
   * @param {string} testID
   * @param {FindArgs} [args]
   * @returns {Promise<boolean>}
   */
  async hasTestID(testID, args) {
    try {
      await this.findByTestID(testID, {...args, timeout: 0})
      return true
    } catch (error) {
      if (error instanceof ElementNotFoundError) {
        return false
      }

      throw error
    }
  }

  /**
   * @param {string|import("selenium-webdriver").WebElement|({selector: string} & FindArgs)} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async _findElement(elementOrIdentifier, args) {
    /** @type {import("selenium-webdriver").WebElement} */
    let element

    if (typeof elementOrIdentifier == "string") {
      element = await this.find(elementOrIdentifier, args)
    } else if (typeof elementOrIdentifier == "object" && elementOrIdentifier !== null && "selector" in elementOrIdentifier) {
      const {selector, ...restArgs} = elementOrIdentifier

      element = await this.find(selector, restArgs)
    } else {
      this.getWebDriver()
      element = /** @type {import("selenium-webdriver").WebElement} */ (elementOrIdentifier)
    }

    return element
  }

  /**
   * Finds a single element by CSS selector without waiting
   * @param {string} selector
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findNoWait(selector, args = {}) {
    await this.driverSetTimeouts(0)

    try {
      return await this.find(selector, args)
    } finally {
      await this.restoreTimeouts()
    }
  }

  /**
   * Clicks an element, allowing selector args when using a CSS selector.
   * @param {string|import("selenium-webdriver").WebElement} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {Promise<void>}
   */
  async click(elementOrIdentifier, args) {
    const {checkInterception = false, clickOffsetX, clickOffsetY, humanStepDelay, humanSteps, method, scrollTo = false, ...findArgs} = args || {}
    const clickArgs = {clickOffsetX, clickOffsetY, humanStepDelay, humanSteps}
    let tries = 0

    while (true) {
      tries++

      try {
        const element = await this._findElement(elementOrIdentifier, findArgs)

        if (scrollTo) {
          await this.scrollElementIntoView(element)
        }

        if (method === "actions") {
          /** @type {{origin: import("selenium-webdriver").WebElement, x?: number, y?: number}} */
          let moveArgs = {origin: element}

          if (clickOffsetX !== undefined || clickOffsetY !== undefined) {
            moveArgs = {origin: element, x: clickOffsetX ?? 0, y: clickOffsetY ?? 0}
          }

          if (checkInterception) await this.throwOnObstructedClickTarget(element, clickOffsetX, clickOffsetY)
          await this.getWebDriver().actions({async: true}).move(moveArgs).click().perform()
        } else if (method === "human") {
          if (checkInterception) await this.throwOnObstructedClickTarget(element, clickOffsetX, clickOffsetY)
          await this.humanClick(element, clickArgs)
        } else if (method === "js") {
          await this.getWebDriver().executeScript("arguments[0].click()", element)
        } else if (method === undefined) {
          await element.click()
        } else {
          throw new Error(`Unknown method: ${method}`)
        }

        break
      } catch (error) {
        if (error instanceof Error) {
          if (error.constructor.name === "ElementClickInterceptedError" || error.constructor.name === "StaleElementReferenceError") {
            throw error
          } else if (error.constructor.name === "ElementNotInteractableError") {
            if (tries >= 3) {
              throw errorWithCause(`Element ${elementOrIdentifier.constructor.name} click failed after ${tries} tries - ${error.constructor.name}: ${error.message}`, error)
            } else {
              await wait(50)
            }
          } else {
            throw errorWithCause(`Element ${elementOrIdentifier.constructor.name} click failed - ${error.constructor.name}: ${error.message}`, error)
          }
        } else {
          throw errorWithCause(`Element ${elementOrIdentifier.constructor.name} click failed - ${typeof error}: ${error}`, error)
        }
      }
    }
  }

  /**
   * @param {import("selenium-webdriver").WebElement} element
   * @param {{clickOffsetX?: number, clickOffsetY?: number, humanStepDelay?: number, humanSteps?: number}} [args]
   * @returns {Promise<void>}
   */
  async humanClick(element, args = {}) {
    const {clickOffsetX = 0, clickOffsetY = 0, humanStepDelay = 75, humanSteps = 4} = args
    const steps = Math.max(1, Math.floor(humanSteps))
    const actions = this.getWebDriver().actions({async: true})

    for (let index = 0; index < steps; index++) {
      const progress = (index + 1) / (steps + 1)
      const wobble = index % 2 === 0 ? 6 : -4

      actions
        .move({
          origin: element,
          x: Math.round(clickOffsetX - ((1 - progress) * 80) + wobble),
          y: Math.round(clickOffsetY - ((1 - progress) * 35) - wobble)
        })
        .pause(humanStepDelay)
    }

    await actions
      .move({origin: element, x: clickOffsetX, y: clickOffsetY})
      .pause(humanStepDelay)
      .click()
      .perform()
  }

  /**
   * Mirrors the WebDriver element-click interception check for pointer-action clicks.
   * `element.click()` refuses to click when another element would receive the click, but
   * Actions API clicks dispatch pointer events at coordinates and silently hit whatever
   * is painted on top. This opt-in pre-check (`checkInterception: true`) makes `actions`/
   * `human` clicks fail loudly (and retryably, through the shared interception handling)
   * instead of silently dropping the press on an overlay.
   * @param {import("selenium-webdriver").WebElement} element
   * @param {number} [clickOffsetX]
   * @param {number} [clickOffsetY]
   * @returns {Promise<void>}
   */
  async throwOnObstructedClickTarget(element, clickOffsetX, clickOffsetY) {
    const obstruction = await this.findPointerClickObstruction(element, clickOffsetX ?? 0, clickOffsetY ?? 0)

    if (obstruction) {
      throw new ElementClickInterceptedError(`Another element would receive the click at (${obstruction.x}, ${obstruction.y}): ${obstruction.description}`)
    }
  }

  /**
   * Hit-tests the pointer click point and returns the element that would intercept the
   * click when it is neither the target nor one of its descendants, matching
   * `element.click()` interception semantics (`pointer-events: none` elements are
   * transparent to the hit-test, descendants of the target are fine).
   * @param {import("selenium-webdriver").WebElement} element
   * @param {number} clickOffsetX
   * @param {number} clickOffsetY
   * @returns {Promise<{description: string, x: number, y: number} | null>}
   */
  async findPointerClickObstruction(element, clickOffsetX, clickOffsetY) {
    return await this.getWebDriver().executeScript(`
      const element = arguments[0]
      const offsetX = arguments[1]
      const offsetY = arguments[2]
      const rect = element.getBoundingClientRect()
      const visibleLeft = Math.max(rect.left, 0)
      const visibleRight = Math.min(rect.right, window.innerWidth)
      const visibleTop = Math.max(rect.top, 0)
      const visibleBottom = Math.min(rect.bottom, window.innerHeight)

      // Outside the viewport there is nothing to hit-test; the pointer action itself
      // reports a move-target-out-of-bounds error in that case.
      if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) return null

      const clickX = ((visibleLeft + visibleRight) / 2) + offsetX
      const clickY = ((visibleTop + visibleBottom) / 2) + offsetY
      const hitElement = document.elementFromPoint(clickX, clickY)

      if (!hitElement || hitElement === element || element.contains(hitElement)) return null

      const descriptionParts = [hitElement.tagName.toLowerCase()]

      if (hitElement.id) descriptionParts.push("#" + hitElement.id)

      const testId = hitElement.getAttribute("data-testid")

      if (testId) descriptionParts.push("[data-testid='" + testId + "']")
      if (typeof hitElement.className == "string" && hitElement.className.trim().length > 0) descriptionParts.push("." + hitElement.className.trim().split(/\\s+/).join("."))

      return {description: descriptionParts.join(""), x: clickX, y: clickY}
    `, element, clickOffsetX, clickOffsetY)
  }

  /**
   * @param {import("selenium-webdriver").WebElement} element
   * @returns {Promise<void>}
   */
  async scrollElementIntoView(element) {
    await this.getWebDriver().actions({async: true}).move({origin: element}).perform()
  }

  /**
   * @param {string|import("selenium-webdriver").WebElement|({selector: string} & FindArgs)} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findScrollTarget(elementOrIdentifier, args) {
    try {
      return await this._findElement(elementOrIdentifier, args)
    } catch (error) {
      if (!isElementUnavailableForScrollError(error) || this.hasExplicitVisibleScrollLookup(elementOrIdentifier, args)) {
        throw error
      }

      return await this.findRenderedScrollTarget(elementOrIdentifier, args, error)
    }
  }

  /**
   * @param {string|import("selenium-webdriver").WebElement|({selector: string} & FindArgs)} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {boolean}
   */
  hasExplicitVisibleScrollLookup(elementOrIdentifier, args) {
    if (hasOwnArg(args, "visible")) return true

    return Boolean(
      typeof elementOrIdentifier == "object" &&
      elementOrIdentifier !== null &&
      "selector" in elementOrIdentifier &&
      hasOwnArg(elementOrIdentifier, "visible")
    )
  }

  /**
   * @param {string|import("selenium-webdriver").WebElement|({selector: string} & FindArgs)} elementOrIdentifier
   * @param {FindArgs | undefined} args
   * @param {unknown} originalError
   * @returns {Promise<import("selenium-webdriver").WebElement>}
   */
  async findRenderedScrollTarget(elementOrIdentifier, args, originalError) {
    const selectorAndArgs = this.getSelectorScrollLookupArgs(elementOrIdentifier, args)

    if (!selectorAndArgs) throw originalError

    const {selector, findArgs} = selectorAndArgs
    const renderedElements = []
    const foundElements = await this.all(selector, {...findArgs, scrollTo: false, timeout: 0, visible: null})

    for (const element of foundElements) {
      if (await this.isRenderedScrollTarget(element)) {
        renderedElements.push(element)
      }
    }

    if (renderedElements.length === 1) return renderedElements[0]

    if (renderedElements.length > 1) {
      throw new Error(`More than 1 rendered elements (${renderedElements.length}) was found by CSS: ${this.getSelector(selector)}`)
    }

    throw originalError
  }

  /**
   * @param {string|import("selenium-webdriver").WebElement|({selector: string} & FindArgs)} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {{selector: string, findArgs: FindArgs} | undefined}
   */
  getSelectorScrollLookupArgs(elementOrIdentifier, args) {
    if (typeof elementOrIdentifier == "string") {
      return {selector: elementOrIdentifier, findArgs: args || {}}
    }

    if (typeof elementOrIdentifier == "object" && elementOrIdentifier !== null && "selector" in elementOrIdentifier) {
      const {selector, ...restArgs} = elementOrIdentifier

      return {selector, findArgs: restArgs}
    }

    return undefined
  }

  /**
   * @param {import("selenium-webdriver").WebElement} element
   * @returns {Promise<boolean>}
   */
  async isRenderedScrollTarget(element) {
    return Boolean(await this.getWebDriver().executeScript(`
      const element = arguments[0]
      if (!(element instanceof Element)) return false

      for (let current = element; current; current = current.parentElement) {
        const style = window.getComputedStyle(current)
        if (current.hidden) return false
        if (current.getAttribute("aria-hidden") === "true") return false
        if (style.display === "none") return false
        if (style.visibility === "hidden" || style.visibility === "collapse") return false
        if (style.opacity === "0") return false
      }

      return Array.from(element.getClientRects()).some((rect) => rect.width > 0 && rect.height > 0)
    `, element))
  }

  /**
   * Scrolls an element into view.
   * @param {string|import("selenium-webdriver").WebElement|({selector: string} & FindArgs)} elementOrIdentifier
   * @param {FindArgs} [args]
   * @returns {Promise<void>}
   */
  async scrollIntoView(elementOrIdentifier, args) {
    const element = await this.findScrollTarget(elementOrIdentifier, args)

    await this.scrollElementIntoView(element)
  }

  /**
   * Scrolls the element with the given test ID into view.
   * @param {string} testID
   * @param {FindArgs} [args]
   * @returns {Promise<void>}
   */
  async scrollTestIdIntoView(testID, args) {
    const element = await this.findScrollTarget(testIdSelector(testID), args)

    await this.scrollElementIntoView(element)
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
    const selectorIdentifier = typeof elementOrIdentifier === "string" || (
      typeof elementOrIdentifier === "object" && elementOrIdentifier !== null && "selector" in elementOrIdentifier
    )

    if (methodName === "click" && args.length > 0 && (selectorIdentifier || isWebDriverElement(elementOrIdentifier))) {
      throw new Error("interact(..., \"click\", ...) does not accept click or finder arguments. Use click(elementOrSelector, args) or put options in the interact selector object.")
    }

    let tries = 0

    while (true) {
      tries++

      /** @type {InteractArgs | undefined} */
      let interactArgs

      if (typeof elementOrIdentifier === "object" && elementOrIdentifier && !isWebDriverElement(elementOrIdentifier)) {
        interactArgs = elementOrIdentifier
      }

      /** @type {FindArgs | undefined} */
      let findArgs

      if (interactArgs) {
        /** @type {FindArgs & {selector?: string, method?: any}} */
        const sanitizedFindArgs = {...interactArgs}

        delete sanitizedFindArgs.selector
        delete sanitizedFindArgs.method
        delete sanitizedFindArgs.checkInterception
        findArgs = sanitizedFindArgs
      }

      const element = interactArgs
        ? await this._findElement(/** @type {{selector: string}} */ (interactArgs).selector, findArgs)
        : await this._findElement(elementOrIdentifier, findArgs)

      try {
        if (methodName === "sendKeys") {
          return await element.sendKeys(...args)
        } else if (methodName === "replaceValueWithJs") {
          return await this.replaceValueWithJs(element, args[0])
        } else if (methodName === "click") {
          if (isWebDriverElement(element)) {
            /** @type {FindArgs} */
            const clickArgs = {}
            if (interactArgs?.checkInterception !== undefined) clickArgs.checkInterception = interactArgs.checkInterception
            if (interactArgs?.method !== undefined) clickArgs.method = interactArgs.method
            if (interactArgs?.scrollTo !== undefined) clickArgs.scrollTo = interactArgs.scrollTo

            await this.click(element, clickArgs)

            return undefined
          }

          return await /** @type {{click: (...clickArgs: any[]) => Promise<any>}} */ (element).click(...args)
        } else if (!(/** @type {any} */ (element))[methodName]) {
          throw new Error(`${element.constructor.name} hasn't an attribute named: ${methodName}`)
        } else if (typeof (/** @type {any} */ (element))[methodName] != "function") {
          throw new Error(`${element.constructor.name}#${methodName} is not a function`)
        }

        // Dont call with candidate, because that will bind the function wrong.
        return await (/** @type {any} */ (element))[methodName](...args)
      } catch (error) {
        if (error instanceof Error) {
          const retryableErrorName = getRetryableInteractErrorName(error)

          if (retryableErrorName) {
            // Retry finding the element and interacting with it
            if (tries >= 3) {
              let elementDescription

              if (typeof elementOrIdentifier == "string") {
                elementDescription = `CSS selector ${elementOrIdentifier}`
              } else {
                elementDescription = `${element.constructor.name}`
              }

              throw errorWithCause(`${elementDescription} ${methodName} failed after ${tries} tries - ${retryableErrorName}: ${error.message}`, error)
            } else {
              await wait(50)
            }
          } else {
            throw errorWithCause(`${element.constructor.name} ${methodName} failed - ${error.constructor.name}: ${error.message}`, error)
          }
        } else {
          throw errorWithCause(`${element.constructor.name} ${methodName} failed - ${typeof error}: ${error}`, error)
        }
      }
    }
  }

  /**
   * Replaces an element's value directly through the DOM — native prototype `value` setter, React
   * value-tracker reset, then `input`/`change` events — bypassing keyboard typing entirely. This is the
   * only clear strategy that reliably drives React Native Web controlled-input state, exposed as the `js`
   * escape hatch on `clearAndSendKeys` and reachable via `interact(el, "replaceValueWithJs", value)`.
   * Prefer fixing the input to be uncontrolled (`defaultValue` + `onChangeText`) instead of leaning on
   * this; controlled-input breakage hits real users too, not only tests.
   * @param {import("selenium-webdriver").WebElement} element
   * @param {string} nextValue
   * @returns {Promise<unknown>}
   */
  async replaceValueWithJs(element, nextValue) {
    const targetValue = String(nextValue ?? "")

    return await this.getWebDriver().executeScript(`
      const element = arguments[0]
      const nextValue = String(arguments[1] ?? "")

      if (typeof element.focus == "function") {
        element.focus()
      }

      if (typeof element.value == "string") {
        const prototype = Object.getPrototypeOf(element)
        const descriptor = Object.getOwnPropertyDescriptor(prototype, "value") || Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value") || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")
        const previousValue = String(element.value)

        if (descriptor && typeof descriptor.set == "function") {
          descriptor.set.call(element, nextValue)
        } else {
          element.value = nextValue
        }

        if (element._valueTracker && typeof element._valueTracker.setValue == "function") {
          element._valueTracker.setValue(previousValue)
        }

        element.dispatchEvent(new Event("input", {bubbles: true}))
        element.dispatchEvent(new Event("change", {bubbles: true}))
        return element.value
      }

      if (element.isContentEditable) {
        element.textContent = nextValue
        element.dispatchEvent(new Event("input", {bubbles: true}))
        return element.textContent
      }

      return null
    `, element, targetValue)
  }

  /**
   * @param {string} selector
   * @param {WaitForNoSelectorArgs} [args]
   * @returns {Promise<void>}
   */
  async waitForNoSelector(selector, args = {}) {
    const {timeout: waitTimeout = this.getTimeouts(), useBaseSelector, ...restArgs} = args

    if (Object.keys(restArgs).length > 0) {
      throw new Error(`Unexpected args: ${Object.keys(restArgs).join(", ")}`)
    }

    const startTime = Date.now()
    const getTimeLeft = () => Math.max(waitTimeout - (Date.now() - startTime), 0)
    const actualSelector = useBaseSelector ? this.getSelector(selector) : selector

    const selectorIsGone = async () => {
      const elements = await this.getWebDriver().findElements(By.css(actualSelector))

      // Not found at all
      if (elements.length === 0) {
        return true
      }

      // Found but not visible
      try {
        const isDisplayed = await elements[0].isDisplayed()

        return !isDisplayed
      } catch (error) {
        if (
          error instanceof Error &&
          (error.constructor.name === "StaleElementReferenceError" || error.message.includes("stale element reference"))
        ) {
          return false
        }

        throw error
      }
    }

    const errorMessage = `timeout while waiting for selector to disappear: ${actualSelector}`
    const implicitTimeoutRestoreAbortController = new AbortController()
    let implicitTimeoutRestoreStarted = false
    const onImplicitTimeoutRestoreStart = () => {
      implicitTimeoutRestoreStarted = true
    }
    const waitForSelectorToDisappear = async () => {
      await this.withTemporaryImplicitTimeout(0, async () => {
        if (implicitTimeoutRestoreAbortController.signal.aborted) return

        if (waitTimeout === 0) {
          if (!await selectorIsGone()) throw new SeleniumError.TimeoutError(`Wait timed out after ${waitTimeout}ms`)
        } else {
          const pollingTimeout = Math.max(getTimeLeft() - IMPLICIT_TIMEOUT_RESTORE_START_BUFFER_MS, 0)

          if (pollingTimeout === 0) {
            if (!await selectorIsGone()) throw new ElementDisappearanceDeadlineError(errorMessage)
          } else {
            try {
              await timeout({timeout: pollingTimeout, errorMessage}, async () => await this.getWebDriver().wait(selectorIsGone, pollingTimeout))
            } catch (error) {
              if (error instanceof Error && !(error instanceof WebDriverError) && error.message === errorMessage) {
                throw new ElementDisappearanceDeadlineError(errorMessage)
              }

              throw error
            }
          }
        }
      }, onImplicitTimeoutRestoreStart)
    }

    if (waitTimeout === 0) {
      await this._withRethrownErrors(waitForSelectorToDisappear)
      return
    }

    try {
      const waitForSelectorToDisappearPromise = waitForSelectorToDisappear()

      await this._withRethrownErrors(async () => {
        try {
          await timeout({timeout: getTimeLeft(), errorMessage}, async () => await waitForSelectorToDisappearPromise)
        } catch (error) {
          if (error instanceof Error && !(error instanceof WebDriverError) && error.message === errorMessage) {
            const deadlineError = new SeleniumError.TimeoutError(errorMessage)

            if (implicitTimeoutRestoreStarted) {
              try {
                await waitForSelectorToDisappearPromise

                return
              } catch (cleanupError) {
                if (!(cleanupError instanceof ElementDisappearanceDeadlineError)) throw cleanupError
              }
            } else {
              this.markSessionUnusable(deadlineError)
            }

            throw deadlineError
          }

          throw error
        }
      })
    } finally {
      implicitTimeoutRestoreAbortController.abort()
    }
  }

  /**
   * @param {() => Promise<any>} callback
   * @returns {Promise<any>}
   */
  async _withRethrownErrors(callback) {
    try {
      return await callback()
    } catch (error) {
      if (error instanceof WebDriverError) {
        throw errorWithCause(`Selenium ${error.constructor.name}: ${error.message}`, error)
      } else {
        throw error
      }
    }
  }
}
