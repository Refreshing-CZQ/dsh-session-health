/**
 * Host half of @zching_chen_/dsh-session-health.
 *
 * Folds one session projection, `sessionHealth`, from committed session events
 * and publishes it to the Client as a ready-made view. The Client only renders
 * the result; it never folds events itself.
 *
 * The light answers one question: is continuing in this window still cheaper and
 * safer than starting a fresh one. Four axes are scored independently, each with
 * an explicit cut point, and the worst axis decides the colour:
 *
 *   1. context occupancy - share of the route window already in use
 *   2. window age        - user turns spent in this same window
 *   3. growth per turn   - window share one extra turn costs, over the session baseline
 *   4. observed failure  - failed tool calls per tool call
 *
 * Capacity is what actually ends a window, so only occupancy and age may declare
 * red on their own. Growth and failure raise a warning, never a verdict.
 *
 * The window itself follows the model. `request/context` states it for the model
 * that request used; `model/selection` states the model the user picked, with no
 * request behind it yet. Folding the selection is what makes the light recolour
 * the moment the model picker changes, instead of one request later: a 1M route
 * read at 50% becomes 12% on the spot, and a 1M route handed a 262k model turns
 * red on the spot.
 */

/** Yellow and red cut points per axis, plus the worst level the axis may reach alone. */
const CUTS = {
  occupancy: { yellow: 0.62, red: 0.74, ceiling: 'red' },
  turns: { yellow: 20, red: 28, ceiling: 'red' },
  growth: { yellow: 0.1, red: 0.18, ceiling: 'yellow' },
  failureRate: { yellow: 0.15, red: 0.2, ceiling: 'yellow' },
}

/**
 * Capacity cut points follow the window instead of a fixed ratio.
 *
 * DSH compacts on its own at min(80% of the window, window - completion reserve -
 * 64k headroom), so the red line is placed exactly there: red means the next turn
 * is about to pay for a compression. Yellow sits one step before it. A 262k route
 * therefore turns red at 75%, a 1M route at 80%, and the same percentage never
 * means the same amount of room on two different routes.
 */
const COMPACT_RATIO = 0.8
const COMPACT_HEADROOM = 65536
const YELLOW_LEAD = 0.12

function occupancyCut(window) {
  if (typeof window !== 'number' || window <= 0) return CUTS.occupancy
  const red = Math.min(COMPACT_RATIO, 1 - COMPACT_HEADROOM / window)
  if (red <= 0.2) return CUTS.occupancy
  return { yellow: Math.max(0.35, red - YELLOW_LEAD), red, ceiling: 'red' }
}

/** Capacity the turn cut was calibrated on. */
const TURNS_BASE_WINDOW = 262144

/**
 * Window age scales with capacity: 20 turns of history is a different proposition
 * in a 1M window than in a 262k one, and a fixed count warned at 20% occupancy.
 * Capped at 4x so an unusually deep route never unarms the axis entirely.
 */
function turnsCut(window) {
  if (typeof window !== 'number' || window <= 0) return CUTS.turns
  const scale = Math.min(4, Math.max(1, window / TURNS_BASE_WINDOW))
  return {
    yellow: Math.round(CUTS.turns.yellow * scale),
    red: Math.round(CUTS.turns.red * scale),
    ceiling: 'red',
  }
}

/** Rate axes need enough samples before they are allowed to speak. */
const FAILURE_SAMPLE = 20

/**
 * Window hints learnt outside one session.
 *
 * A selection event names provider and model but not the capacity behind them,
 * and the projection's `apply` is synchronous while `llm.resolveModelInfo` is
 * not. The Host therefore keeps a model -> contextWindow table here: warmed from
 * the live provider catalog on load and on `llm/adapters-updated`, then topped up
 * from every request the session itself commits. `fold` tries the session's own
 * record first, so replay never needs this table to reproduce a session; the
 * table only fills the gap between a selection and its first request.
 */
const WINDOWS = new Map()

const windowKey = (provider, model) => `${provider ?? '?'}\u0000${model ?? '?'}`

/**
 * Record one model's route window for the current Host process.
 *
 * @param provider - provider route, e.g. `xiaomi`.
 * @param model - exact model id.
 * @param window - positive context window for that route.
 */
export function noteWindow(provider, model, window) {
  if (typeof provider !== 'string' || typeof model !== 'string') return
  if (!Number.isFinite(window) || window <= 0) return
  WINDOWS.set(windowKey(provider, model), window)
}

/** Window hint for one route, or null when this process has never seen it. */
function hintedWindow(provider, model) {
  if (typeof provider !== 'string' || typeof model !== 'string') return null
  return WINDOWS.get(windowKey(provider, model)) ?? null
}

const clamp01 = (value) => Math.min(1, Math.max(0, value))

/**
 * Local schema facade.
 *
 * A profile-linked plugin cannot resolve the Harness-internal zod instance, and
 * the projection registry only calls `schema.parse()`. The declarations stay as
 * readable documentation while parsing as identity.
 */
const stateSchema = { parse: (value) => value }

const viewSchema = { parse: (value) => value }

const initial = () => ({
  turns: 0,
  steps: 0,
  turnSteps: 0,
  pressure: 0,
  window: null,
  windowStale: false,
  switchNote: null,
  knownWindows: {},
  model: null,
  provider: null,
  toolCalls: 0,
  errors: 0,
  repeatRun: 0,
  lastSignature: null,
  calls: {},
  firstPressure: 0,
})

function rememberCall(calls, callId, name, args) {
  const next = { ...calls, [callId]: { name, args: String(args ?? '').slice(0, 400) } }
  const keys = Object.keys(next)
  if (keys.length <= 12) return next
  const trimmed = {}
  for (const key of keys.slice(keys.length - 12)) trimmed[key] = next[key]
  return trimmed
}

/** Remember one route's window inside the folded state, keeping the map small. */
function rememberWindow(known, provider, model, window) {
  if (typeof provider !== 'string' || typeof model !== 'string') return known
  if (!Number.isFinite(window) || window <= 0) return known
  const base = known ?? {}
  const key = windowKey(provider, model)
  if (base[key] === window) return base
  const next = { ...base, [key]: window }
  const keys = Object.keys(next)
  if (keys.length <= 24) return next
  const trimmed = {}
  for (const key of keys.slice(keys.length - 24)) trimmed[key] = next[key]
  return trimmed
}

/**
 * Fold one committed session event into the health state.
 *
 * @param state - previous health state.
 * @param event - session event with `type` and `data`.
 * @returns Next health state; the same object when the event is irrelevant.
 */
export function fold(state, event) {
  const data = event?.data ?? {}
  switch (event.type) {
    case 'turn/start':
      return { ...state, turns: state.turns + 1, turnSteps: 0 }
    case 'step/start':
      return { ...state, steps: state.steps + 1, turnSteps: state.turnSteps + 1 }
    case 'request/context': {
      const model = typeof data.model === 'string' ? data.model : state.model
      const provider = typeof data.provider === 'string' ? data.provider : state.provider
      const hasWindow = typeof data.contextWindow === 'number' && data.contextWindow > 0
      const window = hasWindow ? data.contextWindow : state.window
      return {
        ...state,
        model,
        provider,
        window,
        windowStale: hasWindow ? false : state.windowStale,
        switchNote: hasWindow ? null : state.switchNote,
        knownWindows: hasWindow
          ? rememberWindow(state.knownWindows, provider, model, data.contextWindow)
          : state.knownWindows,
      }
    }
    case 'request/header': {
      const config = data.header?.config ?? {}
      const model = typeof config.model === 'string' ? config.model : state.model
      const provider = typeof config.provider === 'string' ? config.provider : state.provider
      const hasWindow = typeof config.contextWindow === 'number' && config.contextWindow > 0
      const window = hasWindow ? config.contextWindow : state.window
      return {
        ...state,
        model,
        provider,
        window,
        windowStale: hasWindow ? false : state.windowStale,
        switchNote: hasWindow ? null : state.switchNote,
        knownWindows: hasWindow
          ? rememberWindow(state.knownWindows, provider, model, config.contextWindow)
          : state.knownWindows,
      }
    }
    case 'model/selection': {
      /**
       * The picker commits this event before any request exists for the new
       * model, so it is the only chance to react without waiting a full request.
       * The session's own record answers when this route ran before in this
       * window; the process hint answers otherwise; an unknown route keeps the
       * previous window and says so instead of silently reading as green.
       */
      const model = typeof data.model === 'string' ? data.model : state.model
      const provider = typeof data.provider === 'string' ? data.provider : state.provider
      const known =
        (state.knownWindows ?? {})[windowKey(provider, model)] ?? hintedWindow(provider, model)
      const window = known ?? state.window
      /**
       * A window that grew or shrank is the one move worth explaining in the
       * tooltip: the same tokens now fill a different share, which changes the
       * colour without saying anything about the model itself.
       */
      const shifted = known !== null && state.window !== null && known !== state.window
      return {
        ...state,
        model,
        provider,
        window,
        windowStale: known === null,
        switchNote: shifted ? { from: state.window, to: known } : null,
      }
    }
    case 'tool/call': {
      /**
       * `tool/call` carries the call itself (`callId`, `name`, `arguments`), not
       * a message envelope. Remembering it lets `tool/result` name the call and
       * spot the same call repeated back to back.
       */
      const name = typeof data.name === 'string' ? data.name : ''
      const args = String(data.arguments ?? '')
      return {
        ...state,
        calls: rememberCall(state.calls, data.callId, name, args),
        lastSignature: `${name}\u0000${args.slice(0, 200)}`,
      }
    }
    case 'tool/result': {
      const message = data.message ?? {}
      const call = state.calls[message.toolCallId]
      const name = call?.name ?? ''
      const args = call?.args ?? ''
      const signature = `${name}\u0000${args.slice(0, 200)}`
      const repeated =
        state.lastSignature !== null && signature === state.lastSignature
          ? state.repeatRun + 1
          : 0
      return {
        ...state,
        toolCalls: state.toolCalls + 1,
        errors: state.errors + (message.isError === true ? 1 : 0),
        repeatRun: repeated,
        lastSignature: signature,
      }
    }
    case 'assistant/message': {
      const usage = data.usage
      if (!usage) return state
      const pressure =
        (usage.inputTokens ?? 0) +
        (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0)
      const hasWindow = typeof usage.contextWindow === 'number' && usage.contextWindow > 0
      const window = hasWindow ? usage.contextWindow : state.window
      return {
        ...state,
        pressure,
        window,
        windowStale: hasWindow ? false : state.windowStale,
        knownWindows: hasWindow
          ? rememberWindow(state.knownWindows, state.provider, state.model, usage.contextWindow)
          : state.knownWindows,
        firstPressure: state.firstPressure > 0 ? state.firstPressure : pressure,
      }
    }
    default:
      return state
  }
}

/** Rank one measured value against an axis, returning 0 (green) to 1 (red). */
function rank(value, cut) {
  if (value <= 0) return 0
  if (value >= cut.red) return 1
  if (value <= cut.yellow) return (value / cut.yellow) * 0.5
  const span = cut.red - cut.yellow
  return 0.5 + ((value - cut.yellow) / span) * 0.5
}

const LEVEL_ORDER = { green: 0, yellow: 1, red: 2 }

/** Build one axis row, capping its own verdict at the level that axis may reach alone. */
function axisOf(key, label, value, cut, text) {
  const measured = value === null ? 0 : rank(value, cut)
  const raw = measured >= 1 ? 'red' : measured >= 0.5 ? 'yellow' : 'green'
  const level = cut.ceiling === 'yellow' && raw === 'red' ? 'yellow' : raw
  return {
    key,
    label,
    value,
    rank: measured,
    level,
    display: text.display,
    yellowText: text.yellowText,
    redText: text.redText,
  }
}

/** Human window size: 1048576 -> 1M, 262144 -> 256k. */
function formatWindow(window) {
  if (typeof window !== 'number' || window <= 0) return '未知'
  if (window >= 1048576) return `${Math.round(window / 1048576)}M`
  return `${Math.round(window / 1024)}k`
}

/**
 * Turn one health state into the Client-facing view.
 *
 * @param state - folded health state.
 * @returns Wire view: level, the axis that decided it, and the numbers behind it.
 */
export function describe(state) {
  const occupancy =
    state.window === null || state.window === 0 ? null : state.pressure / state.window

  /**
   * Average context growth per user turn, measured against the session's own
   * baseline (the first request's prompt). The baseline is mostly system prompt
   * and tool schemas, so subtracting it stops a single heavy first turn from
   * reading as "every turn costs half the window". Three turns are the minimum:
   * with one or two samples a single big turn would decide the whole verdict.
   */
  const growth =
    state.turns >= 3 && state.firstPressure > 0 && state.window
      ? Math.max(0, (state.pressure - state.firstPressure) / (state.turns - 1) / state.window)
      : null

  const failureRate = state.toolCalls >= FAILURE_SAMPLE ? state.errors / state.toolCalls : 0

  const occCut = occupancyCut(state.window)
  const turnCut = turnsCut(state.window)

  /** Turns left before occupancy reaches the yellow line, at the measured growth. */
  const remaining =
    occupancy === null || growth === null || growth <= 0
      ? null
      : Math.max(0, (occCut.yellow - occupancy) / growth)

  const axes = [
    axisOf('occupancy', '上下文占用', occupancy, occCut, {
      display: occupancy === null ? '未知' : `${Math.round(occupancy * 100)}%`,
      yellowText: `${Math.round(occCut.yellow * 100)}%`,
      redText: `${Math.round(occCut.red * 100)}%`,
    }),
    axisOf('turns', '窗口内用户轮', state.turns, turnCut, {
      display: `${state.turns} 轮`,
      yellowText: String(turnCut.yellow),
      redText: String(turnCut.red),
    }),
    axisOf('growth', '每轮上下文增长', growth, CUTS.growth, {
      display: growth === null ? '样本不足' : `${Math.round(growth * 1000) / 10}%/轮`,
      yellowText: `${Math.round(CUTS.growth.yellow * 100)}%/轮`,
      redText: `${Math.round(CUTS.growth.red * 100)}%/轮`,
    }),
    axisOf('failureRate', '工具失败率', failureRate, CUTS.failureRate, {
      display: `${Math.round(failureRate * 1000) / 10}%`,
      yellowText: `${Math.round(CUTS.failureRate.yellow * 100)}%`,
      redText: `${Math.round(CUTS.failureRate.red * 100)}%`,
    }),
  ]

  const worst = axes.reduce((left, right) =>
    LEVEL_ORDER[right.level] > LEVEL_ORDER[left.level] ||
    (LEVEL_ORDER[right.level] === LEVEL_ORDER[left.level] && right.rank > left.rank)
      ? right
      : left,
  )
  const score = clamp01(worst.rank)
  const level = worst.level
  const stale = state.windowStale === true
  const over = occupancy !== null && occupancy >= 1

  const occupancyPart =
    occupancy === null ? '窗?%' : over ? '超窗' : `${Math.round(occupancy * 100)}%`
  const stalePart = stale && !over && occupancy !== null ? '?' : ''
  const remainingPart =
    level === 'green' || remaining === null || over ? '' : ` · 还可${Math.round(remaining)}轮`
  const label = `${state.turns}轮 · ${occupancyPart}${stalePart}${remainingPart}`

  const reason =
    level === 'green'
      ? '可以继续'
      : worst.key === 'occupancy'
        ? '上下文已经吃掉大半个窗口，再聊下去每轮都在为旧内容付全价'
        : worst.key === 'turns'
          ? '这个窗口聊得够久，历史越长越容易反复踩同一个坑'
          : worst.key === 'growth'
            ? '上下文涨得比预期快，留给后面的余量不多'
            : '工具失败偏多，当前假设或环境多半已经不对'

  const detail = [
    `${level === 'red' ? '建议新开窗口' : level === 'yellow' ? '准备收尾' : '可以继续'}：${reason}`,
    ...(over
      ? [
          `上下文已到当前窗口的 ${Math.round(occupancy * 100)}%，下一个请求得先压缩才能发出去`,
        ]
      : []),
    ...(stale
      ? [
          `窗口未确认：${state.model ?? '新模型'} 的容量还没拿到，先按上一个窗口 ${formatWindow(state.window)} 估算，下一次请求会纠正`,
        ]
      : []),
    ...(state.switchNote && !stale
      ? [
          `刚换模型：窗口 ${formatWindow(state.switchNote.from)} → ${formatWindow(state.switchNote.to)}，占用按新窗口重算；这一项只算容量，不代表模型更强，也不代表更便宜`,
        ]
      : []),
    remaining === null
      ? '还可：暂无样本（要三轮以上才能估算每轮增长）'
      : `还可约 ${Math.round(remaining)} 轮到 ${Math.round(occCut.yellow * 100)}%`,
    ...(growth === null && occupancy !== null && occupancy >= 0.45
      ? [`注意：这一轮已吃掉 ${Math.round(occupancy * 100)}%，下一轮若同样重就会逼近上限`]
      : []),
    ...axes.map(
      (axis) => `${axis.label} ${axis.display}（黄线 ${axis.yellowText}，红线 ${axis.redText}）`,
    ),
    `模型 ${state.model ?? '未知'}｜累计 ${state.steps} 步 / ${state.toolCalls} 次工具调用 / ${state.errors} 次失败`,
  ].join('\n')

  return {
    level,
    score: Math.round(score * 1000) / 1000,
    axis: worst.key,
    label,
    detail,
    turns: state.turns,
    turnSteps: state.turnSteps,
    steps: state.steps,
    pressure: Math.round(state.pressure),
    window: state.window,
    windowStale: stale,
    occupancy: occupancy === null ? null : Math.round(occupancy * 1000) / 1000,
    growth: growth === null ? null : Math.round(growth * 10000) / 10000,
    remaining: remaining === null ? null : Math.round(remaining * 10) / 10,
    toolCalls: state.toolCalls,
    errors: state.errors,
    model: state.model,
  }
}

export const name = '@zching_chen_/dsh-session-health'

export const inject = ['sessionProjections']

export function apply(ctx) {
  ctx.sessionProjections.register({
    key: 'sessionHealth',
    stateVersion: 9,
    stateSchema,
    init: () => initial(),
    apply: fold,
    wire: {
      viewSchema,
      view: describe,
    },
  })

  /**
   * Learn the window of every route the Host can already describe, so a model
   * pick has an answer before its first request. Optional: without `llm` the
   * light still works, just one request behind on a model it has never seen.
   */
  ctx.inject(['llm'], (llmCtx) => {
    const llm = llmCtx.llm

    const warm = async () => {
      try {
        for (const provider of llm.listProviders()) {
          let models = []
          try {
            models = await llm.listModels(provider.id)
          } catch {
            continue
          }
          for (const model of models) {
            try {
              const info = await llm.resolveModelInfo(provider.id, model.id)
              noteWindow(provider.id, model.id, info?.context?.contextWindow)
            } catch {
              /* a route that refuses metadata simply stays unknown */
            }
          }
        }
      } catch {
        /* catalog unavailable: the session's own requests still fill the table */
      }
    }

    warm()
    llmCtx.on('llm/adapters-updated', warm)
  })

  /**
   * Every committed request states the window it actually used. Recording it
   * here keeps the table warm for routes the catalog never described.
   */
  ctx.on('session/event', (_session, event) => {
    if (event?.type !== 'request/context') return
    const data = event.data ?? {}
    noteWindow(data.provider, data.model, data.contextWindow)
  })
}
