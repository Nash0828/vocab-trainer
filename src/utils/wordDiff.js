/**
 * 词句对比工具：忽略标点符号与空白（含中文空格），按"词干 token"逐词对齐，
 * 用于答题判定、错题本/历史记录中着色展示
 */

// 提取词干 token：只保留字母数字及词内连字符/撇号（don't、well-known 视为一个词），
// 忽略所有标点与空白（含全角空格、中英文标点）
export function tokensOf(input, caseSensitive = false) {
  const m = String(input || '').match(/[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*/g) || []
  return m.map((t) => (caseSensitive ? t : t.toLowerCase()))
}

// 展示用拆分：词（含词内撇号/连字符及词尾撇号）与独立标点分开，保留原文
const DISPLAY_TOKEN_RE = /[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*['’]*|[^\s]+/g
export function displayTokensOf(input) {
  return String(input || '').match(DISPLAY_TOKEN_RE) || []
}
// 展示 token 的词干（用于对错比对）；纯标点返回空串
export function stemOf(token) {
  const m = String(token).match(/[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*/)
  return m ? m[0].toLowerCase() : ''
}

/**
 * 判定用户输入是否与答案一致
 * @param {string} userInput 用户输入
 * @param {string} rightAnswer 正确答案
 * @param {boolean} caseSensitive 是否区分大小写
 * @param {boolean} isPhrase 短语/句子（true）：忽略标点与空白，仅逐词比较；
 *                           单词（false）：整串精确比较（去除首尾空格）
 */
export function isAnswerMatch(userInput, rightAnswer, caseSensitive = false, isPhrase = false) {
  if (!isPhrase) {
    const u = String(userInput || '').trim()
    const r = String(rightAnswer || '').trim()
    return caseSensitive ? u === r : u.toLowerCase() === r.toLowerCase()
  }
  const u = tokensOf(userInput, caseSensitive)
  const r = tokensOf(rightAnswer, caseSensitive)
  return r.length > 0 && u.length === r.length && u.every((t, i) => t === r[i])
}

/**
 * 最长公共子序列对齐：返回两侧 token 的匹配标记
 * 用于避免"少写/多写一个词导致后面整段错位标红"
 */
function lcsAlign(right, user) {
  const n = right.length
  const m = user.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = right[i] === user[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const rightMatched = new Array(n).fill(false)
  const userMatched = new Array(m).fill(false)
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (right[i] === user[j]) {
      rightMatched[i] = true
      userMatched[j] = true
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++
    } else {
      j++
    }
  }
  return { rightMatched, userMatched }
}

// 标点归一化：统一中英文引号/撇号写法，便于与答案比对
function punctKey(token) {
  return String(token)
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .trim()
}

// 判断展示 token 是否为标点（不含字母数字即为标点）
function isPunctToken(token) {
  return !stemOf(token) && String(token).trim() !== ''
}

/**
 * 标点对齐：按"标点序列"做 LCS，返回展示 token 下标 → 是否与参考一致的 Map
 * 多一个/少一个标点不会让后面所有标点跟着错位
 */
function matchPunct(displayTokens, otherTokens) {
  const own = []
  const other = []
  displayTokens.forEach((w, i) => {
    if (isPunctToken(w)) own.push({ i, s: punctKey(w) })
  })
  otherTokens.forEach((w) => {
    if (isPunctToken(w)) other.push(punctKey(w))
  })
  const { rightMatched } = lcsAlign(own.map((o) => o.s), other)
  const map = new Map()
  own.forEach((o, k) => map.set(o.i, !!rightMatched[k]))
  return map
}

// 供展示层使用：参考句的词按对齐结果标对错，标点也按与作答是否一致标色
export function diffAnswerWords(rightAnswer, userInput, caseSensitive = false) {
  const right = tokensOf(rightAnswer, caseSensitive)
  const user = tokensOf(userInput, caseSensitive)
  const { rightMatched } = lcsAlign(right, user)
  const words = displayTokensOf(rightAnswer)
  const punctMatch = matchPunct(words, displayTokensOf(userInput))
  let idx = 0
  return words.map((w, di) => {
    const stem = stemOf(w)
    if (!stem) return { word: w, ok: punctMatch.get(di) === true, punct: true }
    const ok = idx < right.length && rightMatched[idx]
    idx++
    return { word: w, ok, punct: false }
  })
}

/**
 * 逐词对比：返回用户输入各词的匹配标记（忽略标点/空白），用于着色展示
 * 展示层保留原文大小写与标点；词按 LCS 对齐，标点按标点序列对齐
 * 多写/少写/替换一个词不会让后面所有词跟着标红
 * @returns {Array<{word: string, ok: boolean, punct: boolean}>}
 */
export function diffUserWords(userInput, rightAnswer, caseSensitive = false) {
  const right = tokensOf(rightAnswer, caseSensitive)
  const userTokens = tokensOf(userInput, caseSensitive)
  const { userMatched } = lcsAlign(right, userTokens)
  const words = displayTokensOf(userInput)
  const punctMatch = matchPunct(words, displayTokensOf(rightAnswer))
  let idx = 0
  return words.map((w, di) => {
    const stem = stemOf(w)
    if (!stem) return { word: w, ok: punctMatch.get(di) === true, punct: true }
    const ok = idx < userTokens.length && userMatched[idx]
    idx++
    return { word: w, ok, punct: false }
  })
}
